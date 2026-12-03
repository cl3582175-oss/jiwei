CREATE TABLE `active_index` (
	`key` text PRIMARY KEY NOT NULL,
	`manifest_id` text NOT NULL,
	`sequence` integer NOT NULL,
	FOREIGN KEY (`manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `answer_evidence_links` (
	`id` text PRIMARY KEY NOT NULL,
	`message_id` text NOT NULL,
	`citation_entry_id` text NOT NULL,
	`run_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`chunk_revision_id` text,
	`location_payload_id` text,
	`text_hash` text NOT NULL,
	`coverage_state` text NOT NULL,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`citation_entry_id`) REFERENCES `citation_entries`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `rag_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attempt_id`) REFERENCES `model_evidence_attempts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chunk_revision_id`) REFERENCES `retrieval_chunk_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`location_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `answer_feedback` (
	`id` text PRIMARY KEY NOT NULL,
	`message_id` text NOT NULL,
	`run_id` text NOT NULL,
	`type` text NOT NULL,
	`note_payload_id` text,
	`evidence_refs` text NOT NULL,
	`issue_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `rag_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`note_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`issue_id`) REFERENCES `health_issues`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `artifact_dependencies` (
	`id` text PRIMARY KEY NOT NULL,
	`artifact_ref` text NOT NULL,
	`parent_evidence_id` text,
	`parent_artifact_ref` text,
	`purpose` text NOT NULL,
	`authorization_context` text NOT NULL,
	`policy_epoch` integer NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`parent_evidence_id`) REFERENCES `evidence_snapshots`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `artifact_dependencies_i0` ON `artifact_dependencies` (`parent_evidence_id`);--> statement-breakpoint
CREATE TABLE `change_previews` (
	`id` text PRIMARY KEY NOT NULL,
	`draft_id` text,
	`action` text NOT NULL,
	`base_manifest_id` text,
	`content_hash` text NOT NULL,
	`permission_hash` text NOT NULL,
	`config_hash` text NOT NULL,
	`impact_payload_id` text,
	`expires_at` integer NOT NULL,
	`consumed_at` integer,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`draft_id`) REFERENCES `representation_drafts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`base_manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`impact_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `citation_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`scope_type` text NOT NULL,
	`scope_id` text NOT NULL,
	`citation_no` integer NOT NULL,
	`evidence_id` text,
	`bundle_id` text,
	`content_hash` text NOT NULL,
	`retired` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`evidence_id`) REFERENCES `evidence_snapshots`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`bundle_id`) REFERENCES `evidence_bundles`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `citation_entries_u0` ON `citation_entries` (`scope_type`,`scope_id`,`citation_no`);--> statement-breakpoint
CREATE TABLE `citation_send_members` (
	`id` text PRIMARY KEY NOT NULL,
	`citation_entry_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`step` integer NOT NULL,
	`send_state` text NOT NULL,
	`content_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`citation_entry_id`) REFERENCES `citation_entries`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attempt_id`) REFERENCES `model_evidence_attempts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `citation_send_members_u0` ON `citation_send_members` (`citation_entry_id`,`attempt_id`,`step`);--> statement-breakpoint
CREATE TABLE `claim_reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`claim_payload_id` text,
	`evidence_refs` text NOT NULL,
	`condition_payload_id` text,
	`effective_time` text NOT NULL,
	`machine_suggestion_payload_id` text,
	`human_conclusion_payload_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`claim_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`condition_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`machine_suggestion_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`human_conclusion_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `conflict_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`claim_refs` text NOT NULL,
	`evidence_refs` text NOT NULL,
	`condition_payload_id` text,
	`machine_suggestion_payload_id` text,
	`human_conclusion_payload_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`condition_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`machine_suggestion_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`human_conclusion_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `derived_payloads` (
	`id` text PRIMARY KEY NOT NULL,
	`scope_key` text NOT NULL,
	`content_hash` text NOT NULL,
	`bytes` blob NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `derived_payloads_u0` ON `derived_payloads` (`scope_key`,`content_hash`);--> statement-breakpoint
CREATE TABLE `embedding_cache_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`embedding_profile_id` text NOT NULL,
	`compatibility_epoch` text NOT NULL,
	`actual_input_hash` text NOT NULL,
	`representation_context_hash` text NOT NULL,
	`scope_key` text NOT NULL,
	`vector_payload_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`embedding_profile_id`) REFERENCES `embedding_profiles`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`compatibility_epoch`) REFERENCES `embedding_compatibility_epochs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`vector_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `embedding_cache_entries_u0` ON `embedding_cache_entries` (`embedding_profile_id`,`compatibility_epoch`,`actual_input_hash`,`representation_context_hash`,`scope_key`);--> statement-breakpoint
CREATE TABLE `embedding_compatibility_epochs` (
	`id` text PRIMARY KEY NOT NULL,
	`profile_id` text NOT NULL,
	`policy_id` text,
	`policy_version` text NOT NULL,
	`epoch` integer NOT NULL,
	`served_identity` text NOT NULL,
	`probe_set_hash` text,
	`baseline_hash` text,
	`lease_expires_at` integer,
	`last_probe_at` integer,
	`state` text NOT NULL,
	`reason_code` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`profile_id`) REFERENCES `embedding_profiles`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`policy_id`) REFERENCES `embedding_compatibility_policies`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `embedding_compatibility_epochs_u0` ON `embedding_compatibility_epochs` (`id`,`profile_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `embedding_compatibility_epochs_u1` ON `embedding_compatibility_epochs` (`profile_id`,`epoch`);--> statement-breakpoint
CREATE TABLE `embedding_compatibility_policies` (
	`id` text PRIMARY KEY NOT NULL,
	`version` text NOT NULL,
	`policy` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `embedding_profiles` (
	`id` text PRIMARY KEY NOT NULL,
	`profile` text NOT NULL,
	`profile_hash` text NOT NULL,
	`output_dimension` integer NOT NULL,
	`distance_metric` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `eval_case_results` (
	`id` text PRIMARY KEY NOT NULL,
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
	FOREIGN KEY (`matrix_cell_id`) REFERENCES `eval_expected_matrix`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `eval_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`execution_attempt_id`) REFERENCES `eval_execution_attempts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`scoring_attempt_id`) REFERENCES `eval_scoring_attempts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `eval_case_results_u0` ON `eval_case_results` (`scoring_attempt_id`,`dimension`);--> statement-breakpoint
CREATE TABLE `eval_cases` (
	`id` text PRIMARY KEY NOT NULL,
	`version_id` text NOT NULL,
	`question_payload_id` text,
	`scenario` text NOT NULL,
	`format` text NOT NULL,
	`scope` text NOT NULL,
	`expected_atom_refs` text NOT NULL,
	`expected_answer_payload_id` text,
	`must_pass` integer NOT NULL,
	`author` text NOT NULL,
	`status` text NOT NULL,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`version_id`) REFERENCES `eval_dataset_versions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`question_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`expected_answer_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `eval_cases_u0` ON `eval_cases` (`id`,`version_id`);--> statement-breakpoint
CREATE TABLE `eval_dataset_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`dataset_id` text NOT NULL,
	`version` integer NOT NULL,
	`collection_hash` text NOT NULL,
	`state` text NOT NULL,
	`frozen_at` integer,
	`annotation_provenance` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`dataset_id`) REFERENCES `eval_datasets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `eval_dataset_versions_u0` ON `eval_dataset_versions` (`dataset_id`,`version`);--> statement-breakpoint
CREATE TABLE `eval_datasets` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`updated_by` text
);
--> statement-breakpoint
CREATE TABLE `eval_evidence_atoms` (
	`id` text PRIMARY KEY NOT NULL,
	`dataset_version_id` text NOT NULL,
	`source_key` text NOT NULL,
	`root_type` text NOT NULL,
	`root_id` text NOT NULL,
	`original_hash` text NOT NULL,
	`native_spans` text NOT NULL,
	`assertion_payload_id` text,
	`required_context_payload_id` text,
	`units` text NOT NULL,
	`equivalence_policy` text NOT NULL,
	`human_origin` text NOT NULL,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	`equivalence_payload_id` text,
	`human_basis_payload_id` text,
	FOREIGN KEY (`dataset_version_id`) REFERENCES `eval_dataset_versions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assertion_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`required_context_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`equivalence_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`human_basis_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `eval_execution_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`matrix_cell_id` text NOT NULL,
	`attempt` integer NOT NULL,
	`status` text NOT NULL,
	`trace_refs` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `eval_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`matrix_cell_id`) REFERENCES `eval_expected_matrix`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `eval_execution_attempts_u0` ON `eval_execution_attempts` (`run_id`,`matrix_cell_id`,`attempt`);--> statement-breakpoint
CREATE TABLE `eval_expected_matrix` (
	`id` text PRIMARY KEY NOT NULL,
	`plan_id` text NOT NULL,
	`dataset_version_id` text NOT NULL,
	`case_id` text NOT NULL,
	`configuration_id` text NOT NULL,
	`repetition` integer NOT NULL,
	`source_bindings` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`plan_id`) REFERENCES `eval_plans`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`dataset_version_id`) REFERENCES `eval_dataset_versions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`case_id`) REFERENCES `eval_cases`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `eval_expected_matrix_u0` ON `eval_expected_matrix` (`plan_id`,`case_id`,`configuration_id`,`repetition`);--> statement-breakpoint
CREATE UNIQUE INDEX `eval_expected_matrix_u1` ON `eval_expected_matrix` (`id`,`plan_id`);--> statement-breakpoint
CREATE TABLE `eval_metric_results` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`metric_version` text NOT NULL,
	`eligible_n` integer NOT NULL,
	`frozen_n` integer NOT NULL,
	`attempted_n` integer NOT NULL,
	`completed_n` integer NOT NULL,
	`valid_n` integer NOT NULL,
	`failed_n` integer NOT NULL,
	`unscored_n` integer NOT NULL,
	`invalidated_n` integer NOT NULL,
	`excluded_by_policy_n` integer NOT NULL,
	`official_value` real,
	`diagnostic_partial` real,
	`reason_code` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `eval_runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `eval_plans` (
	`id` text PRIMARY KEY NOT NULL,
	`dataset_version_id` text NOT NULL,
	`configurations` text NOT NULL,
	`baseline_manifest_id` text NOT NULL,
	`candidate_manifest_id` text NOT NULL,
	`model_hash` text NOT NULL,
	`strategy_hash` text NOT NULL,
	`control_hash` text NOT NULL,
	`repetitions` integer NOT NULL,
	`budget` text NOT NULL,
	`matrix_hash` text NOT NULL,
	`result_selection_policy` text NOT NULL,
	`frozen_at` integer,
	`created_at` integer NOT NULL,
	`model_profile_id` text NOT NULL,
	`metric_version` text NOT NULL,
	`gate_policy_id` text NOT NULL,
	`judge_prompt_hash` text NOT NULL,
	`judge_parser_hash` text NOT NULL,
	`plan_hash` text NOT NULL,
	FOREIGN KEY (`dataset_version_id`) REFERENCES `eval_dataset_versions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`baseline_manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`candidate_manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`gate_policy_id`) REFERENCES `quality_gate_policies`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `eval_plans_u0` ON `eval_plans` (`id`,`dataset_version_id`);--> statement-breakpoint
CREATE TABLE `eval_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`eval_plan_id` text NOT NULL,
	`parser_version` text NOT NULL,
	`metric_version` text NOT NULL,
	`status` text NOT NULL,
	`budget` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`eval_plan_id`) REFERENCES `eval_plans`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `eval_runs_u0` ON `eval_runs` (`id`,`eval_plan_id`);--> statement-breakpoint
CREATE TABLE `eval_scoring_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`execution_attempt_id` text NOT NULL,
	`attempt` integer NOT NULL,
	`judge_type` text NOT NULL,
	`judge_profile` text NOT NULL,
	`metric_version` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`execution_attempt_id`) REFERENCES `eval_execution_attempts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `eval_scoring_attempts_u0` ON `eval_scoring_attempts` (`execution_attempt_id`,`attempt`);--> statement-breakpoint
CREATE TABLE `evidence_bundle_members` (
	`id` text PRIMARY KEY NOT NULL,
	`bundle_id` text NOT NULL,
	`evidence_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`bundle_id`) REFERENCES `evidence_bundles`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`evidence_id`) REFERENCES `evidence_snapshots`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `evidence_bundle_members_u0` ON `evidence_bundle_members` (`bundle_id`,`ordinal`);--> statement-breakpoint
CREATE TABLE `evidence_bundles` (
	`id` text PRIMARY KEY NOT NULL,
	`content_hash` text NOT NULL,
	`relations` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `evidence_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`vault_id` text NOT NULL,
	`root_type` text NOT NULL,
	`root_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`view` text NOT NULL,
	`spans` text NOT NULL,
	`content_hash` text NOT NULL,
	`trust` text NOT NULL,
	`provenance` text NOT NULL,
	`navigation_target` text NOT NULL,
	`body_payload_id` text,
	`auxiliary_payload_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`body_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`auxiliary_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `health_checks` (
	`id` text PRIMARY KEY NOT NULL,
	`root_type` text NOT NULL,
	`root_id` text NOT NULL,
	`detector_version` text NOT NULL,
	`checked_at` integer NOT NULL,
	`manifest_id` text,
	`result_state` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `health_issues` (
	`id` text PRIMARY KEY NOT NULL,
	`check_id` text NOT NULL,
	`root_type` text NOT NULL,
	`root_id` text NOT NULL,
	`location_payload_id` text,
	`category` text NOT NULL,
	`severity` text NOT NULL,
	`basis_payload_id` text,
	`detector_origin` text NOT NULL,
	`review_status` text NOT NULL,
	`resolution` text NOT NULL,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`updated_by` text,
	FOREIGN KEY (`check_id`) REFERENCES `health_checks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`location_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`basis_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `health_observations` (
	`id` text PRIMARY KEY NOT NULL,
	`check_id` text NOT NULL,
	`unit_ref` text NOT NULL,
	`metric` text NOT NULL,
	`value` real,
	`unit` text NOT NULL,
	`denominator` real,
	`reason_code` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`check_id`) REFERENCES `health_checks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `index_candidate_decisions` (
	`id` text PRIMARY KEY NOT NULL,
	`candidate_manifest_id` text NOT NULL,
	`action` text NOT NULL,
	`from_state` text NOT NULL,
	`to_state` text NOT NULL,
	`preview_id` text NOT NULL,
	`actor` text NOT NULL,
	`reason` text NOT NULL,
	`created_at` integer NOT NULL,
	`reason_payload_id` text,
	`availability` text NOT NULL,
	FOREIGN KEY (`candidate_manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`preview_id`) REFERENCES `change_previews`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`reason_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `index_manifest_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`manifest_id` text NOT NULL,
	`root_type` text NOT NULL,
	`root_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `index_manifest_entries_u0` ON `index_manifest_entries` (`manifest_id`,`root_type`,`root_id`);--> statement-breakpoint
CREATE TABLE `index_manifests` (
	`id` text PRIMARY KEY NOT NULL,
	`base_manifest_id` text,
	`member_hash` text NOT NULL,
	`embedding_profile_id` text,
	`compatibility_epoch` text,
	`lexical_index_id` text,
	`lexical_binding` text NOT NULL,
	`vector_binding` text NOT NULL,
	`strategy_hash` text NOT NULL,
	`purpose` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`embedding_profile_id`) REFERENCES `embedding_profiles`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`compatibility_epoch`) REFERENCES `embedding_compatibility_epochs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`lexical_index_id`) REFERENCES `lexical_index_catalog`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `index_pins` (
	`id` text PRIMARY KEY NOT NULL,
	`manifest_id` text NOT NULL,
	`physical_index_id` text,
	`owner_type` text NOT NULL,
	`owner_id` text NOT NULL,
	`expires_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`physical_index_id`) REFERENCES `vector_index_catalog`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `index_pins_u0` ON `index_pins` (`owner_type`,`owner_id`,`manifest_id`);--> statement-breakpoint
CREATE TABLE `index_publications` (
	`id` text PRIMARY KEY NOT NULL,
	`from_manifest_id` text,
	`to_manifest_id` text NOT NULL,
	`gate_run_id` text,
	`preview_id` text,
	`actor` text NOT NULL,
	`reason` text NOT NULL,
	`rollback_of` text,
	`created_at` integer NOT NULL,
	`reason_payload_id` text,
	`availability` text NOT NULL,
	FOREIGN KEY (`from_manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`to_manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`gate_run_id`) REFERENCES `quality_gate_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`preview_id`) REFERENCES `change_previews`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`reason_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `index_revision_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`projection_id` text NOT NULL,
	`chunk_revision_id` text NOT NULL,
	`embedding_profile_id` text NOT NULL,
	`compatibility_epoch` text NOT NULL,
	`physical_index_id` text NOT NULL,
	`actual_input_hash` text NOT NULL,
	`vec_rowid` integer NOT NULL,
	`state` text NOT NULL,
	`reason_code` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`projection_id`) REFERENCES `retrieval_projections`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chunk_revision_id`) REFERENCES `retrieval_chunk_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`embedding_profile_id`) REFERENCES `embedding_profiles`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`compatibility_epoch`) REFERENCES `embedding_compatibility_epochs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`physical_index_id`) REFERENCES `vector_index_catalog`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `index_revision_entries_u0` ON `index_revision_entries` (`physical_index_id`,`projection_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `index_revision_entries_u1` ON `index_revision_entries` (`physical_index_id`,`vec_rowid`);--> statement-breakpoint
CREATE TABLE `knowledge_gap_candidates` (
	`id` text PRIMARY KEY NOT NULL,
	`authorized_query_refs` text NOT NULL,
	`topic_payload_id` text,
	`evidence_coverage` text NOT NULL,
	`review_status` text NOT NULL,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`topic_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `knowledge_lineage` (
	`id` text PRIMARY KEY NOT NULL,
	`from_ref` text NOT NULL,
	`to_ref` text NOT NULL,
	`relation` text NOT NULL,
	`revision_id` text,
	`basis` text NOT NULL,
	`validation` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `legacy_representation_mappings` (
	`id` text PRIMARY KEY NOT NULL,
	`legacy_type` text NOT NULL,
	`legacy_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`chunk_revision_id` text,
	`unit_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chunk_revision_id`) REFERENCES `retrieval_chunk_revisions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `legacy_representation_mappings_u0` ON `legacy_representation_mappings` (`legacy_type`,`legacy_id`);--> statement-breakpoint
CREATE TABLE `lexical_index_catalog` (
	`id` text PRIMARY KEY NOT NULL,
	`generation` integer NOT NULL,
	`schema_hash` text NOT NULL,
	`serialization_version` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `lexical_index_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`lexical_index_id` text NOT NULL,
	`chunk_revision_id` text NOT NULL,
	`serialization_version` text NOT NULL,
	`actual_input_hash` text NOT NULL,
	`fts_rowid` integer,
	`identifier_rowid` integer,
	`field_rowid` integer,
	`state` text NOT NULL,
	`reason_code` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`lexical_index_id`) REFERENCES `lexical_index_catalog`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chunk_revision_id`) REFERENCES `retrieval_chunk_revisions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lexical_index_entries_u0` ON `lexical_index_entries` (`lexical_index_id`,`chunk_revision_id`,`serialization_version`);--> statement-breakpoint
CREATE UNIQUE INDEX `lexical_index_entries_u1` ON `lexical_index_entries` (`lexical_index_id`,`fts_rowid`);--> statement-breakpoint
CREATE TABLE `manifest_lexical_members` (
	`id` text PRIMARY KEY NOT NULL,
	`manifest_id` text NOT NULL,
	`lexical_entry_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`lexical_entry_id`) REFERENCES `lexical_index_entries`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `manifest_lexical_members_u0` ON `manifest_lexical_members` (`manifest_id`,`lexical_entry_id`);--> statement-breakpoint
CREATE TABLE `manifest_projection_members` (
	`id` text PRIMARY KEY NOT NULL,
	`manifest_id` text NOT NULL,
	`index_entry_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`index_entry_id`) REFERENCES `index_revision_entries`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `manifest_projection_members_u0` ON `manifest_projection_members` (`manifest_id`,`index_entry_id`);--> statement-breakpoint
CREATE TABLE `manual_unit_constraints` (
	`id` text PRIMARY KEY NOT NULL,
	`root_type` text NOT NULL,
	`root_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`draft_id` text NOT NULL,
	`operation` text NOT NULL,
	`anchors` text NOT NULL,
	`from_to_refs` text NOT NULL,
	`before_hash` text NOT NULL,
	`after_hash` text NOT NULL,
	`patch_payload_id` text,
	`author` text NOT NULL,
	`reason` text NOT NULL,
	`edit_sequence` integer NOT NULL,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`draft_id`) REFERENCES `representation_drafts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`patch_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `model_evidence_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`attempt` integer NOT NULL,
	`step` integer NOT NULL,
	`context_plan_id` text NOT NULL,
	`protocol` text NOT NULL,
	`model_profile` text NOT NULL,
	`ordered_evidence_refs` text NOT NULL,
	`evidence_digest` text NOT NULL,
	`budget` text NOT NULL,
	`truncation` text NOT NULL,
	`send_status` text NOT NULL,
	`http_status` integer,
	`capture_state` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `rag_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`context_plan_id`) REFERENCES `rag_context_plans`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `model_evidence_attempts_u0` ON `model_evidence_attempts` (`run_id`,`attempt`,`step`);--> statement-breakpoint
CREATE TABLE `override_rebase_decisions` (
	`id` text PRIMARY KEY NOT NULL,
	`original_constraint_id` text NOT NULL,
	`new_revision_id` text NOT NULL,
	`snapshot_hash` text NOT NULL,
	`recipe_id` text NOT NULL,
	`candidate_anchor_mappings` text NOT NULL,
	`state` text NOT NULL,
	`validation` text NOT NULL,
	`actor` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`original_constraint_id`) REFERENCES `manual_unit_constraints`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`new_revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `parser_artifacts` (
	`id` text PRIMARY KEY NOT NULL,
	`revision_id` text NOT NULL,
	`parser_profile_id` text,
	`snapshot_hash` text,
	`artifact_hash` text NOT NULL,
	`format_family` text NOT NULL,
	`capabilities` text NOT NULL,
	`provenance` text NOT NULL,
	`source_maps_payload_id` text,
	`body_payload_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parser_profile_id`) REFERENCES `parser_profiles`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_maps_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`body_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `parser_artifacts_i0` ON `parser_artifacts` (`revision_id`);--> statement-breakpoint
CREATE TABLE `parser_profiles` (
	`id` text PRIMARY KEY NOT NULL,
	`engine` text NOT NULL,
	`package_version` text NOT NULL,
	`model_hash` text,
	`grammar_hash` text,
	`runtime_capabilities` text NOT NULL,
	`profile_hash` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `processing_stage_events` (
	`id` text PRIMARY KEY NOT NULL,
	`root_type` text NOT NULL,
	`root_id` text NOT NULL,
	`job_id` text NOT NULL,
	`attempt` integer NOT NULL,
	`stage` text NOT NULL,
	`status` text NOT NULL,
	`started_at` integer,
	`ended_at` integer,
	`count` integer,
	`reason_code` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `quality_gate_policies` (
	`id` text PRIMARY KEY NOT NULL,
	`policy_version` text NOT NULL,
	`mandatory_checks` text NOT NULL,
	`must_pass_case_rules` text NOT NULL,
	`scenario_thresholds` text NOT NULL,
	`sample_rules` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `quality_gate_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`policy_id` text NOT NULL,
	`eval_run_id` text NOT NULL,
	`values` text NOT NULL,
	`denominators` text NOT NULL,
	`decision` text NOT NULL,
	`reasons` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`policy_id`) REFERENCES `quality_gate_policies`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`eval_run_id`) REFERENCES `eval_runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `rag_candidates` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`stage` text NOT NULL,
	`channel` text NOT NULL,
	`chunk_revision_id` text NOT NULL,
	`raw_rank` integer,
	`raw_score` real,
	`fused_rank` integer,
	`final_rank` integer,
	`decision` text NOT NULL,
	`reason_code` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `rag_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chunk_revision_id`) REFERENCES `retrieval_chunk_revisions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `rag_context_plans` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`attempt` integer NOT NULL,
	`step` integer NOT NULL,
	`model_profile` text NOT NULL,
	`token_ledger` text NOT NULL,
	`evidence_selection` text NOT NULL,
	`omission` text NOT NULL,
	`facet_coverage` text NOT NULL,
	`stop_reason` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `rag_runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `rag_context_plans_u0` ON `rag_context_plans` (`run_id`,`attempt`,`step`);--> statement-breakpoint
CREATE TABLE `rag_query_plans` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`original_query_hash` text NOT NULL,
	`plan_payload_id` text,
	`effective_scope_hash` text NOT NULL,
	`planner_version` text NOT NULL,
	`budget` text NOT NULL,
	`stop_reason` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `rag_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`plan_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `rag_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`conversation_id` text,
	`message_id` text,
	`query_payload_id` text,
	`original_query_hash` text NOT NULL,
	`scope_hash` text NOT NULL,
	`manifest_id` text NOT NULL,
	`config_hash` text NOT NULL,
	`parent_run_id` text,
	`intent` text NOT NULL,
	`status` text NOT NULL,
	`retention` text NOT NULL,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`query_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `rag_stage_events` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`stage` text NOT NULL,
	`status` text NOT NULL,
	`duration_ms` real NOT NULL,
	`input_summary` text NOT NULL,
	`output_summary` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `rag_runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `rag_stage_events_u0` ON `rag_stage_events` (`run_id`,`sequence`);--> statement-breakpoint
CREATE TABLE `representation_drafts` (
	`id` text PRIMARY KEY NOT NULL,
	`base_revision_id` text NOT NULL,
	`base_content_hash` text NOT NULL,
	`patches_payload_id` text,
	`edit_sequence` integer NOT NULL,
	`author` text NOT NULL,
	`state` text NOT NULL,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`updated_by` text,
	FOREIGN KEY (`base_revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`patches_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `representation_revisions` (
	`id` text PRIMARY KEY NOT NULL,
	`root_type` text NOT NULL,
	`root_id` text NOT NULL,
	`original_content_hash` text,
	`parent_revision_id` text,
	`origin` text NOT NULL,
	`parser_profile_id` text,
	`recipe_id` text,
	`source_epoch` integer NOT NULL,
	`content_inventory_hash` text,
	`content_hash` text NOT NULL,
	`author` text NOT NULL,
	`reason` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`updated_by` text,
	`reason_payload_id` text,
	`availability` text NOT NULL,
	FOREIGN KEY (`parser_profile_id`) REFERENCES `parser_profiles`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`reason_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `representation_revisions_u0` ON `representation_revisions` (`id`,`root_type`,`root_id`);--> statement-breakpoint
CREATE INDEX `representation_revisions_i0` ON `representation_revisions` (`root_type`,`root_id`,`source_epoch`);--> statement-breakpoint
CREATE TABLE `representation_units` (
	`id` text PRIMARY KEY NOT NULL,
	`revision_id` text NOT NULL,
	`unit_id` text NOT NULL,
	`logical_unit_id` text NOT NULL,
	`parent_unit_id` text,
	`kind` text NOT NULL,
	`ordinal` integer NOT NULL,
	`legacy_identity` text,
	`body_payload_id` text,
	`content_hash` text NOT NULL,
	`location_payload_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`body_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`location_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `representation_units_u0` ON `representation_units` (`revision_id`,`unit_id`);--> statement-breakpoint
CREATE TABLE `retrieval_chunk_revisions` (
	`id` text PRIMARY KEY NOT NULL,
	`revision_id` text NOT NULL,
	`logical_unit_id` text NOT NULL,
	`stable_owner_type` text NOT NULL,
	`stable_owner_id` text NOT NULL,
	`kind` text NOT NULL,
	`ordinal` integer NOT NULL,
	`ordered_span_refs` text NOT NULL,
	`body_payload_id` text,
	`aux_payload_id` text,
	`parent_chunk_id` text,
	`relations` text NOT NULL,
	`manual_constraint_refs` text NOT NULL,
	`enabled` integer NOT NULL,
	`content_hash` text NOT NULL,
	`availability` text NOT NULL,
	`legacy_metadata` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`body_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`aux_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `retrieval_chunk_revisions_u0` ON `retrieval_chunk_revisions` (`id`,`revision_id`);--> statement-breakpoint
CREATE INDEX `retrieval_chunk_revisions_i0` ON `retrieval_chunk_revisions` (`stable_owner_type`,`stable_owner_id`);--> statement-breakpoint
CREATE INDEX `retrieval_chunk_revisions_i1` ON `retrieval_chunk_revisions` (`revision_id`,`ordinal`);--> statement-breakpoint
CREATE TABLE `retrieval_projections` (
	`id` text PRIMARY KEY NOT NULL,
	`chunk_revision_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`ordered_source_spans` text NOT NULL,
	`encoding_spans` text NOT NULL,
	`context_refs` text NOT NULL,
	`embedding_profile_id` text NOT NULL,
	`serialization_version` text NOT NULL,
	`actual_input_hash` text NOT NULL,
	`representation_context_hash` text NOT NULL,
	`token_measurement` text NOT NULL,
	`coverage` text NOT NULL,
	`index_state` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`chunk_revision_id`) REFERENCES `retrieval_chunk_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`embedding_profile_id`) REFERENCES `embedding_profiles`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `retrieval_projections_u0` ON `retrieval_projections` (`id`,`chunk_revision_id`,`embedding_profile_id`);--> statement-breakpoint
CREATE INDEX `retrieval_projections_i0` ON `retrieval_projections` (`chunk_revision_id`);--> statement-breakpoint
CREATE TABLE `safe_audit_payloads` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_audit_id` text,
	`schema_version` text NOT NULL,
	`action` text NOT NULL,
	`result` text NOT NULL,
	`count` integer,
	`duration_ms` real,
	`safe_ref` text NOT NULL,
	`error_code` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `similarity_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`member_refs` text NOT NULL,
	`type` text NOT NULL,
	`similarity` real,
	`time_condition` text NOT NULL,
	`human_decision` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `source_content_inventory` (
	`id` text PRIMARY KEY NOT NULL,
	`revision_id` text NOT NULL,
	`native_spans` text NOT NULL,
	`measurement_unit` text NOT NULL,
	`denominator` real,
	`denominator_state` text NOT NULL,
	`represented` text NOT NULL,
	`lexical_indexed` text NOT NULL,
	`vector_indexed` text NOT NULL,
	`excluded` text NOT NULL,
	`unavailable` text NOT NULL,
	`reason_code` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `vector_index_catalog` (
	`id` text PRIMARY KEY NOT NULL,
	`embedding_profile_id` text NOT NULL,
	`compatibility_epoch` text NOT NULL,
	`generation` integer NOT NULL,
	`table_name` text NOT NULL,
	`dimension` integer NOT NULL,
	`metric` text NOT NULL,
	`schema_version` text NOT NULL,
	`schema_hash` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`embedding_profile_id`) REFERENCES `embedding_profiles`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`compatibility_epoch`) REFERENCES `embedding_compatibility_epochs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vector_index_catalog_u0` ON `vector_index_catalog` (`table_name`);--> statement-breakpoint
CREATE UNIQUE INDEX `vector_index_catalog_u1` ON `vector_index_catalog` (`embedding_profile_id`,`compatibility_epoch`,`generation`);--> statement-breakpoint
CREATE UNIQUE INDEX `vector_index_catalog_u2` ON `vector_index_catalog` (`id`,`embedding_profile_id`,`compatibility_epoch`);
--> statement-breakpoint
-- RAG v3 invariants beyond Drizzle schema expressiveness.
CREATE TRIGGER derived_payloads_immutable BEFORE UPDATE ON derived_payloads WHEN NEW.id IS NOT OLD.id OR NEW.scope_key IS NOT OLD.scope_key OR NEW.content_hash IS NOT OLD.content_hash OR NEW.bytes IS NOT OLD.bytes OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER derived_payloads_values_insert BEFORE INSERT ON derived_payloads WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER derived_payloads_values_update BEFORE UPDATE ON derived_payloads WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER parser_profiles_immutable BEFORE UPDATE ON parser_profiles WHEN NEW.id IS NOT OLD.id OR NEW.engine IS NOT OLD.engine OR NEW.package_version IS NOT OLD.package_version OR NEW.model_hash IS NOT OLD.model_hash OR NEW.grammar_hash IS NOT OLD.grammar_hash OR NEW.runtime_capabilities IS NOT OLD.runtime_capabilities OR NEW.profile_hash IS NOT OLD.profile_hash OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER parser_profiles_retain_identity BEFORE DELETE ON parser_profiles BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER parser_profiles_values_insert BEFORE INSERT ON parser_profiles WHEN (NEW.runtime_capabilities IS NOT NULL AND NOT json_valid(NEW.runtime_capabilities)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER parser_profiles_values_update BEFORE UPDATE ON parser_profiles WHEN (NEW.runtime_capabilities IS NOT NULL AND NOT json_valid(NEW.runtime_capabilities)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_profiles_immutable BEFORE UPDATE ON embedding_profiles WHEN NEW.id IS NOT OLD.id OR NEW.profile IS NOT OLD.profile OR NEW.profile_hash IS NOT OLD.profile_hash OR NEW.output_dimension IS NOT OLD.output_dimension OR NEW.distance_metric IS NOT OLD.distance_metric OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_profiles_retain_identity BEFORE DELETE ON embedding_profiles BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_profiles_values_insert BEFORE INSERT ON embedding_profiles WHEN (NEW.profile IS NOT NULL AND NOT json_valid(NEW.profile)) OR (NEW.output_dimension IS NOT NULL AND (typeof(NEW.output_dimension) != 'integer' OR NEW.output_dimension < 0 OR NEW.output_dimension > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_profiles_values_update BEFORE UPDATE ON embedding_profiles WHEN (NEW.profile IS NOT NULL AND NOT json_valid(NEW.profile)) OR (NEW.output_dimension IS NOT NULL AND (typeof(NEW.output_dimension) != 'integer' OR NEW.output_dimension < 0 OR NEW.output_dimension > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_compatibility_policies_immutable BEFORE UPDATE ON embedding_compatibility_policies WHEN NEW.id IS NOT OLD.id OR NEW.version IS NOT OLD.version OR NEW.policy IS NOT OLD.policy OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_compatibility_policies_retain_identity BEFORE DELETE ON embedding_compatibility_policies BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_compatibility_policies_values_insert BEFORE INSERT ON embedding_compatibility_policies WHEN (NEW.policy IS NOT NULL AND NOT json_valid(NEW.policy)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_compatibility_policies_values_update BEFORE UPDATE ON embedding_compatibility_policies WHEN (NEW.policy IS NOT NULL AND NOT json_valid(NEW.policy)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_compatibility_epochs_immutable BEFORE UPDATE ON embedding_compatibility_epochs WHEN NEW.id IS NOT OLD.id OR NEW.profile_id IS NOT OLD.profile_id OR NEW.policy_id IS NOT OLD.policy_id OR NEW.policy_version IS NOT OLD.policy_version OR NEW.epoch IS NOT OLD.epoch OR NEW.served_identity IS NOT OLD.served_identity OR NEW.probe_set_hash IS NOT OLD.probe_set_hash OR NEW.baseline_hash IS NOT OLD.baseline_hash OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_compatibility_epochs_retain_identity BEFORE DELETE ON embedding_compatibility_epochs BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_compatibility_epochs_values_insert BEFORE INSERT ON embedding_compatibility_epochs WHEN (NEW.epoch IS NOT NULL AND (typeof(NEW.epoch) != 'integer' OR NEW.epoch < 0 OR NEW.epoch > 9007199254740991)) OR (NEW.served_identity IS NOT NULL AND NOT json_valid(NEW.served_identity)) OR (NEW.lease_expires_at IS NOT NULL AND (typeof(NEW.lease_expires_at) != 'integer' OR NEW.lease_expires_at < 0 OR NEW.lease_expires_at > 9007199254740991)) OR (NEW.last_probe_at IS NOT NULL AND (typeof(NEW.last_probe_at) != 'integer' OR NEW.last_probe_at < 0 OR NEW.last_probe_at > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_compatibility_epochs_values_update BEFORE UPDATE ON embedding_compatibility_epochs WHEN (NEW.epoch IS NOT NULL AND (typeof(NEW.epoch) != 'integer' OR NEW.epoch < 0 OR NEW.epoch > 9007199254740991)) OR (NEW.served_identity IS NOT NULL AND NOT json_valid(NEW.served_identity)) OR (NEW.lease_expires_at IS NOT NULL AND (typeof(NEW.lease_expires_at) != 'integer' OR NEW.lease_expires_at < 0 OR NEW.lease_expires_at > 9007199254740991)) OR (NEW.last_probe_at IS NOT NULL AND (typeof(NEW.last_probe_at) != 'integer' OR NEW.last_probe_at < 0 OR NEW.last_probe_at > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX embedding_compatibility_epochs_policy_id_fk ON embedding_compatibility_epochs(policy_id);
--> statement-breakpoint
CREATE TRIGGER representation_revisions_immutable BEFORE UPDATE ON representation_revisions WHEN NEW.id IS NOT OLD.id OR NEW.root_type IS NOT OLD.root_type OR NEW.root_id IS NOT OLD.root_id OR NEW.original_content_hash IS NOT OLD.original_content_hash OR NEW.parent_revision_id IS NOT OLD.parent_revision_id OR NEW.origin IS NOT OLD.origin OR NEW.parser_profile_id IS NOT OLD.parser_profile_id OR NEW.recipe_id IS NOT OLD.recipe_id OR NEW.source_epoch IS NOT OLD.source_epoch OR NEW.content_inventory_hash IS NOT OLD.content_inventory_hash OR NEW.content_hash IS NOT OLD.content_hash OR NEW.author IS NOT OLD.author OR NEW.reason IS NOT OLD.reason OR NEW.created_at IS NOT OLD.created_at OR NEW.updated_by IS NOT OLD.updated_by BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER representation_revisions_retain_identity BEFORE DELETE ON representation_revisions BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER representation_revisions_reason_payload_id_detach BEFORE UPDATE ON representation_revisions WHEN NEW.reason_payload_id IS NOT NULL AND NEW.reason_payload_id IS NOT OLD.reason_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER representation_revisions_reason_payload_id_unavailable AFTER UPDATE ON representation_revisions WHEN OLD.reason_payload_id IS NOT NULL AND NEW.reason_payload_id IS NULL BEGIN UPDATE representation_revisions SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER representation_revisions_values_insert BEFORE INSERT ON representation_revisions WHEN (NEW.source_epoch IS NOT NULL AND (typeof(NEW.source_epoch) != 'integer' OR NEW.source_epoch < 0 OR NEW.source_epoch > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) OR (NEW.deleted_at IS NOT NULL AND (typeof(NEW.deleted_at) != 'integer' OR NEW.deleted_at < 0 OR NEW.deleted_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER representation_revisions_values_update BEFORE UPDATE ON representation_revisions WHEN (NEW.source_epoch IS NOT NULL AND (typeof(NEW.source_epoch) != 'integer' OR NEW.source_epoch < 0 OR NEW.source_epoch > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) OR (NEW.deleted_at IS NOT NULL AND (typeof(NEW.deleted_at) != 'integer' OR NEW.deleted_at < 0 OR NEW.deleted_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX representation_revisions_parser_profile_id_fk ON representation_revisions(parser_profile_id);
--> statement-breakpoint
CREATE INDEX representation_revisions_reason_payload_id_fk ON representation_revisions(reason_payload_id);
--> statement-breakpoint
CREATE TRIGGER parser_artifacts_immutable BEFORE UPDATE ON parser_artifacts WHEN NEW.id IS NOT OLD.id OR NEW.revision_id IS NOT OLD.revision_id OR NEW.parser_profile_id IS NOT OLD.parser_profile_id OR NEW.snapshot_hash IS NOT OLD.snapshot_hash OR NEW.artifact_hash IS NOT OLD.artifact_hash OR NEW.format_family IS NOT OLD.format_family OR NEW.capabilities IS NOT OLD.capabilities OR NEW.provenance IS NOT OLD.provenance OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER parser_artifacts_retain_identity BEFORE DELETE ON parser_artifacts BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER parser_artifacts_source_maps_payload_id_detach BEFORE UPDATE ON parser_artifacts WHEN NEW.source_maps_payload_id IS NOT NULL AND NEW.source_maps_payload_id IS NOT OLD.source_maps_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER parser_artifacts_body_payload_id_detach BEFORE UPDATE ON parser_artifacts WHEN NEW.body_payload_id IS NOT NULL AND NEW.body_payload_id IS NOT OLD.body_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER parser_artifacts_source_maps_payload_id_unavailable AFTER UPDATE ON parser_artifacts WHEN OLD.source_maps_payload_id IS NOT NULL AND NEW.source_maps_payload_id IS NULL BEGIN UPDATE parser_artifacts SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER parser_artifacts_body_payload_id_unavailable AFTER UPDATE ON parser_artifacts WHEN OLD.body_payload_id IS NOT NULL AND NEW.body_payload_id IS NULL BEGIN UPDATE parser_artifacts SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER parser_artifacts_values_insert BEFORE INSERT ON parser_artifacts WHEN (NEW.capabilities IS NOT NULL AND NOT json_valid(NEW.capabilities)) OR (NEW.provenance IS NOT NULL AND NOT json_valid(NEW.provenance)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER parser_artifacts_values_update BEFORE UPDATE ON parser_artifacts WHEN (NEW.capabilities IS NOT NULL AND NOT json_valid(NEW.capabilities)) OR (NEW.provenance IS NOT NULL AND NOT json_valid(NEW.provenance)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX parser_artifacts_parser_profile_id_fk ON parser_artifacts(parser_profile_id);
--> statement-breakpoint
CREATE INDEX parser_artifacts_source_maps_payload_id_fk ON parser_artifacts(source_maps_payload_id);
--> statement-breakpoint
CREATE INDEX parser_artifacts_body_payload_id_fk ON parser_artifacts(body_payload_id);
--> statement-breakpoint
CREATE TRIGGER representation_units_immutable BEFORE UPDATE ON representation_units WHEN NEW.id IS NOT OLD.id OR NEW.revision_id IS NOT OLD.revision_id OR NEW.unit_id IS NOT OLD.unit_id OR NEW.logical_unit_id IS NOT OLD.logical_unit_id OR NEW.parent_unit_id IS NOT OLD.parent_unit_id OR NEW.kind IS NOT OLD.kind OR NEW.ordinal IS NOT OLD.ordinal OR NEW.legacy_identity IS NOT OLD.legacy_identity OR NEW.content_hash IS NOT OLD.content_hash OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER representation_units_retain_identity BEFORE DELETE ON representation_units BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER representation_units_body_payload_id_detach BEFORE UPDATE ON representation_units WHEN NEW.body_payload_id IS NOT NULL AND NEW.body_payload_id IS NOT OLD.body_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER representation_units_location_payload_id_detach BEFORE UPDATE ON representation_units WHEN NEW.location_payload_id IS NOT NULL AND NEW.location_payload_id IS NOT OLD.location_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER representation_units_body_payload_id_unavailable AFTER UPDATE ON representation_units WHEN OLD.body_payload_id IS NOT NULL AND NEW.body_payload_id IS NULL BEGIN UPDATE representation_units SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER representation_units_location_payload_id_unavailable AFTER UPDATE ON representation_units WHEN OLD.location_payload_id IS NOT NULL AND NEW.location_payload_id IS NULL BEGIN UPDATE representation_units SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER representation_units_values_insert BEFORE INSERT ON representation_units WHEN (NEW.ordinal IS NOT NULL AND (typeof(NEW.ordinal) != 'integer' OR NEW.ordinal < 0 OR NEW.ordinal > 9007199254740991)) OR (NEW.legacy_identity IS NOT NULL AND NOT json_valid(NEW.legacy_identity)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER representation_units_values_update BEFORE UPDATE ON representation_units WHEN (NEW.ordinal IS NOT NULL AND (typeof(NEW.ordinal) != 'integer' OR NEW.ordinal < 0 OR NEW.ordinal > 9007199254740991)) OR (NEW.legacy_identity IS NOT NULL AND NOT json_valid(NEW.legacy_identity)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX representation_units_body_payload_id_fk ON representation_units(body_payload_id);
--> statement-breakpoint
CREATE INDEX representation_units_location_payload_id_fk ON representation_units(location_payload_id);
--> statement-breakpoint
CREATE TRIGGER retrieval_chunk_revisions_immutable BEFORE UPDATE ON retrieval_chunk_revisions WHEN NEW.id IS NOT OLD.id OR NEW.revision_id IS NOT OLD.revision_id OR NEW.logical_unit_id IS NOT OLD.logical_unit_id OR NEW.stable_owner_type IS NOT OLD.stable_owner_type OR NEW.stable_owner_id IS NOT OLD.stable_owner_id OR NEW.kind IS NOT OLD.kind OR NEW.ordinal IS NOT OLD.ordinal OR NEW.ordered_span_refs IS NOT OLD.ordered_span_refs OR NEW.parent_chunk_id IS NOT OLD.parent_chunk_id OR NEW.relations IS NOT OLD.relations OR NEW.manual_constraint_refs IS NOT OLD.manual_constraint_refs OR NEW.enabled IS NOT OLD.enabled OR NEW.content_hash IS NOT OLD.content_hash OR NEW.legacy_metadata IS NOT OLD.legacy_metadata OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_chunk_revisions_retain_identity BEFORE DELETE ON retrieval_chunk_revisions BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_chunk_revisions_body_payload_id_detach BEFORE UPDATE ON retrieval_chunk_revisions WHEN NEW.body_payload_id IS NOT NULL AND NEW.body_payload_id IS NOT OLD.body_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_chunk_revisions_aux_payload_id_detach BEFORE UPDATE ON retrieval_chunk_revisions WHEN NEW.aux_payload_id IS NOT NULL AND NEW.aux_payload_id IS NOT OLD.aux_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_chunk_revisions_body_payload_id_unavailable AFTER UPDATE ON retrieval_chunk_revisions WHEN OLD.body_payload_id IS NOT NULL AND NEW.body_payload_id IS NULL BEGIN UPDATE retrieval_chunk_revisions SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER retrieval_chunk_revisions_aux_payload_id_unavailable AFTER UPDATE ON retrieval_chunk_revisions WHEN OLD.aux_payload_id IS NOT NULL AND NEW.aux_payload_id IS NULL BEGIN UPDATE retrieval_chunk_revisions SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER retrieval_chunk_revisions_values_insert BEFORE INSERT ON retrieval_chunk_revisions WHEN (NEW.ordinal IS NOT NULL AND (typeof(NEW.ordinal) != 'integer' OR NEW.ordinal < 0 OR NEW.ordinal > 9007199254740991)) OR (NEW.ordered_span_refs IS NOT NULL AND NOT json_valid(NEW.ordered_span_refs)) OR (NEW.relations IS NOT NULL AND NOT json_valid(NEW.relations)) OR (NEW.manual_constraint_refs IS NOT NULL AND NOT json_valid(NEW.manual_constraint_refs)) OR (NEW.legacy_metadata IS NOT NULL AND NOT json_valid(NEW.legacy_metadata)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_chunk_revisions_values_update BEFORE UPDATE ON retrieval_chunk_revisions WHEN (NEW.ordinal IS NOT NULL AND (typeof(NEW.ordinal) != 'integer' OR NEW.ordinal < 0 OR NEW.ordinal > 9007199254740991)) OR (NEW.ordered_span_refs IS NOT NULL AND NOT json_valid(NEW.ordered_span_refs)) OR (NEW.relations IS NOT NULL AND NOT json_valid(NEW.relations)) OR (NEW.manual_constraint_refs IS NOT NULL AND NOT json_valid(NEW.manual_constraint_refs)) OR (NEW.legacy_metadata IS NOT NULL AND NOT json_valid(NEW.legacy_metadata)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX retrieval_chunk_revisions_body_payload_id_fk ON retrieval_chunk_revisions(body_payload_id);
--> statement-breakpoint
CREATE INDEX retrieval_chunk_revisions_aux_payload_id_fk ON retrieval_chunk_revisions(aux_payload_id);
--> statement-breakpoint
CREATE TRIGGER source_content_inventory_immutable BEFORE UPDATE ON source_content_inventory WHEN NEW.id IS NOT OLD.id OR NEW.revision_id IS NOT OLD.revision_id OR NEW.native_spans IS NOT OLD.native_spans OR NEW.measurement_unit IS NOT OLD.measurement_unit OR NEW.denominator IS NOT OLD.denominator OR NEW.denominator_state IS NOT OLD.denominator_state OR NEW.represented IS NOT OLD.represented OR NEW.lexical_indexed IS NOT OLD.lexical_indexed OR NEW.vector_indexed IS NOT OLD.vector_indexed OR NEW.excluded IS NOT OLD.excluded OR NEW.unavailable IS NOT OLD.unavailable OR NEW.reason_code IS NOT OLD.reason_code OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER source_content_inventory_retain_identity BEFORE DELETE ON source_content_inventory BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER source_content_inventory_values_insert BEFORE INSERT ON source_content_inventory WHEN (NEW.native_spans IS NOT NULL AND NOT json_valid(NEW.native_spans)) OR (NEW.represented IS NOT NULL AND NOT json_valid(NEW.represented)) OR (NEW.lexical_indexed IS NOT NULL AND NOT json_valid(NEW.lexical_indexed)) OR (NEW.vector_indexed IS NOT NULL AND NOT json_valid(NEW.vector_indexed)) OR (NEW.excluded IS NOT NULL AND NOT json_valid(NEW.excluded)) OR (NEW.unavailable IS NOT NULL AND NOT json_valid(NEW.unavailable)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER source_content_inventory_values_update BEFORE UPDATE ON source_content_inventory WHEN (NEW.native_spans IS NOT NULL AND NOT json_valid(NEW.native_spans)) OR (NEW.represented IS NOT NULL AND NOT json_valid(NEW.represented)) OR (NEW.lexical_indexed IS NOT NULL AND NOT json_valid(NEW.lexical_indexed)) OR (NEW.vector_indexed IS NOT NULL AND NOT json_valid(NEW.vector_indexed)) OR (NEW.excluded IS NOT NULL AND NOT json_valid(NEW.excluded)) OR (NEW.unavailable IS NOT NULL AND NOT json_valid(NEW.unavailable)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX source_content_inventory_revision_id_fk ON source_content_inventory(revision_id);
--> statement-breakpoint
CREATE TRIGGER representation_drafts_immutable BEFORE UPDATE ON representation_drafts WHEN NEW.id IS NOT OLD.id OR NEW.base_revision_id IS NOT OLD.base_revision_id OR NEW.base_content_hash IS NOT OLD.base_content_hash OR NEW.author IS NOT OLD.author OR NEW.created_at IS NOT OLD.created_at OR NEW.updated_by IS NOT OLD.updated_by BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER representation_drafts_patches_payload_id_unavailable AFTER UPDATE ON representation_drafts WHEN OLD.patches_payload_id IS NOT NULL AND NEW.patches_payload_id IS NULL BEGIN UPDATE representation_drafts SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER representation_drafts_values_insert BEFORE INSERT ON representation_drafts WHEN (NEW.edit_sequence IS NOT NULL AND (typeof(NEW.edit_sequence) != 'integer' OR NEW.edit_sequence < 0 OR NEW.edit_sequence > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) OR (NEW.deleted_at IS NOT NULL AND (typeof(NEW.deleted_at) != 'integer' OR NEW.deleted_at < 0 OR NEW.deleted_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER representation_drafts_values_update BEFORE UPDATE ON representation_drafts WHEN (NEW.edit_sequence IS NOT NULL AND (typeof(NEW.edit_sequence) != 'integer' OR NEW.edit_sequence < 0 OR NEW.edit_sequence > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) OR (NEW.deleted_at IS NOT NULL AND (typeof(NEW.deleted_at) != 'integer' OR NEW.deleted_at < 0 OR NEW.deleted_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX representation_drafts_base_revision_id_fk ON representation_drafts(base_revision_id);
--> statement-breakpoint
CREATE INDEX representation_drafts_patches_payload_id_fk ON representation_drafts(patches_payload_id);
--> statement-breakpoint
CREATE TRIGGER manual_unit_constraints_immutable BEFORE UPDATE ON manual_unit_constraints WHEN NEW.id IS NOT OLD.id OR NEW.root_type IS NOT OLD.root_type OR NEW.root_id IS NOT OLD.root_id OR NEW.revision_id IS NOT OLD.revision_id OR NEW.draft_id IS NOT OLD.draft_id OR NEW.operation IS NOT OLD.operation OR NEW.anchors IS NOT OLD.anchors OR NEW.from_to_refs IS NOT OLD.from_to_refs OR NEW.before_hash IS NOT OLD.before_hash OR NEW.after_hash IS NOT OLD.after_hash OR NEW.author IS NOT OLD.author OR NEW.reason IS NOT OLD.reason OR NEW.edit_sequence IS NOT OLD.edit_sequence OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manual_unit_constraints_retain_identity BEFORE DELETE ON manual_unit_constraints BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manual_unit_constraints_patch_payload_id_detach BEFORE UPDATE ON manual_unit_constraints WHEN NEW.patch_payload_id IS NOT NULL AND NEW.patch_payload_id IS NOT OLD.patch_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manual_unit_constraints_patch_payload_id_unavailable AFTER UPDATE ON manual_unit_constraints WHEN OLD.patch_payload_id IS NOT NULL AND NEW.patch_payload_id IS NULL BEGIN UPDATE manual_unit_constraints SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER manual_unit_constraints_values_insert BEFORE INSERT ON manual_unit_constraints WHEN (NEW.anchors IS NOT NULL AND NOT json_valid(NEW.anchors)) OR (NEW.from_to_refs IS NOT NULL AND NOT json_valid(NEW.from_to_refs)) OR (NEW.edit_sequence IS NOT NULL AND (typeof(NEW.edit_sequence) != 'integer' OR NEW.edit_sequence < 0 OR NEW.edit_sequence > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manual_unit_constraints_values_update BEFORE UPDATE ON manual_unit_constraints WHEN (NEW.anchors IS NOT NULL AND NOT json_valid(NEW.anchors)) OR (NEW.from_to_refs IS NOT NULL AND NOT json_valid(NEW.from_to_refs)) OR (NEW.edit_sequence IS NOT NULL AND (typeof(NEW.edit_sequence) != 'integer' OR NEW.edit_sequence < 0 OR NEW.edit_sequence > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX manual_unit_constraints_revision_id_fk ON manual_unit_constraints(revision_id);
--> statement-breakpoint
CREATE INDEX manual_unit_constraints_draft_id_fk ON manual_unit_constraints(draft_id);
--> statement-breakpoint
CREATE INDEX manual_unit_constraints_patch_payload_id_fk ON manual_unit_constraints(patch_payload_id);
--> statement-breakpoint
CREATE TRIGGER override_rebase_decisions_immutable BEFORE UPDATE ON override_rebase_decisions WHEN NEW.id IS NOT OLD.id OR NEW.original_constraint_id IS NOT OLD.original_constraint_id OR NEW.new_revision_id IS NOT OLD.new_revision_id OR NEW.snapshot_hash IS NOT OLD.snapshot_hash OR NEW.recipe_id IS NOT OLD.recipe_id OR NEW.candidate_anchor_mappings IS NOT OLD.candidate_anchor_mappings OR NEW.state IS NOT OLD.state OR NEW.validation IS NOT OLD.validation OR NEW.actor IS NOT OLD.actor OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER override_rebase_decisions_retain_identity BEFORE DELETE ON override_rebase_decisions BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER override_rebase_decisions_values_insert BEFORE INSERT ON override_rebase_decisions WHEN (NEW.candidate_anchor_mappings IS NOT NULL AND NOT json_valid(NEW.candidate_anchor_mappings)) OR (NEW.validation IS NOT NULL AND NOT json_valid(NEW.validation)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER override_rebase_decisions_values_update BEFORE UPDATE ON override_rebase_decisions WHEN (NEW.candidate_anchor_mappings IS NOT NULL AND NOT json_valid(NEW.candidate_anchor_mappings)) OR (NEW.validation IS NOT NULL AND NOT json_valid(NEW.validation)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX override_rebase_decisions_original_constraint_id_fk ON override_rebase_decisions(original_constraint_id);
--> statement-breakpoint
CREATE INDEX override_rebase_decisions_new_revision_id_fk ON override_rebase_decisions(new_revision_id);
--> statement-breakpoint
CREATE TRIGGER retrieval_projections_immutable BEFORE UPDATE ON retrieval_projections WHEN NEW.id IS NOT OLD.id OR NEW.chunk_revision_id IS NOT OLD.chunk_revision_id OR NEW.revision_id IS NOT OLD.revision_id OR NEW.ordered_source_spans IS NOT OLD.ordered_source_spans OR NEW.encoding_spans IS NOT OLD.encoding_spans OR NEW.context_refs IS NOT OLD.context_refs OR NEW.embedding_profile_id IS NOT OLD.embedding_profile_id OR NEW.serialization_version IS NOT OLD.serialization_version OR NEW.actual_input_hash IS NOT OLD.actual_input_hash OR NEW.representation_context_hash IS NOT OLD.representation_context_hash OR NEW.token_measurement IS NOT OLD.token_measurement OR NEW.coverage IS NOT OLD.coverage OR NEW.index_state IS NOT OLD.index_state OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_projections_retain_identity BEFORE DELETE ON retrieval_projections BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_projections_values_insert BEFORE INSERT ON retrieval_projections WHEN (NEW.ordered_source_spans IS NOT NULL AND NOT json_valid(NEW.ordered_source_spans)) OR (NEW.encoding_spans IS NOT NULL AND NOT json_valid(NEW.encoding_spans)) OR (NEW.context_refs IS NOT NULL AND NOT json_valid(NEW.context_refs)) OR (NEW.token_measurement IS NOT NULL AND NOT json_valid(NEW.token_measurement)) OR (NEW.coverage IS NOT NULL AND NOT json_valid(NEW.coverage)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_projections_values_update BEFORE UPDATE ON retrieval_projections WHEN (NEW.ordered_source_spans IS NOT NULL AND NOT json_valid(NEW.ordered_source_spans)) OR (NEW.encoding_spans IS NOT NULL AND NOT json_valid(NEW.encoding_spans)) OR (NEW.context_refs IS NOT NULL AND NOT json_valid(NEW.context_refs)) OR (NEW.token_measurement IS NOT NULL AND NOT json_valid(NEW.token_measurement)) OR (NEW.coverage IS NOT NULL AND NOT json_valid(NEW.coverage)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX retrieval_projections_revision_id_fk ON retrieval_projections(revision_id);
--> statement-breakpoint
CREATE INDEX retrieval_projections_embedding_profile_id_fk ON retrieval_projections(embedding_profile_id);
--> statement-breakpoint
CREATE TRIGGER vector_index_catalog_immutable BEFORE UPDATE ON vector_index_catalog WHEN NEW.id IS NOT OLD.id OR NEW.embedding_profile_id IS NOT OLD.embedding_profile_id OR NEW.compatibility_epoch IS NOT OLD.compatibility_epoch OR NEW.generation IS NOT OLD.generation OR NEW.table_name IS NOT OLD.table_name OR NEW.dimension IS NOT OLD.dimension OR NEW.metric IS NOT OLD.metric OR NEW.schema_version IS NOT OLD.schema_version OR NEW.schema_hash IS NOT OLD.schema_hash OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER vector_index_catalog_retain_identity BEFORE DELETE ON vector_index_catalog BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER vector_index_catalog_values_insert BEFORE INSERT ON vector_index_catalog WHEN (NEW.generation IS NOT NULL AND (typeof(NEW.generation) != 'integer' OR NEW.generation < 0 OR NEW.generation > 9007199254740991)) OR (NEW.dimension IS NOT NULL AND (typeof(NEW.dimension) != 'integer' OR NEW.dimension < 0 OR NEW.dimension > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER vector_index_catalog_values_update BEFORE UPDATE ON vector_index_catalog WHEN (NEW.generation IS NOT NULL AND (typeof(NEW.generation) != 'integer' OR NEW.generation < 0 OR NEW.generation > 9007199254740991)) OR (NEW.dimension IS NOT NULL AND (typeof(NEW.dimension) != 'integer' OR NEW.dimension < 0 OR NEW.dimension > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX vector_index_catalog_compatibility_epoch_fk ON vector_index_catalog(compatibility_epoch);
--> statement-breakpoint
CREATE TRIGGER embedding_cache_entries_immutable BEFORE UPDATE ON embedding_cache_entries WHEN NEW.id IS NOT OLD.id OR NEW.embedding_profile_id IS NOT OLD.embedding_profile_id OR NEW.compatibility_epoch IS NOT OLD.compatibility_epoch OR NEW.actual_input_hash IS NOT OLD.actual_input_hash OR NEW.representation_context_hash IS NOT OLD.representation_context_hash OR NEW.scope_key IS NOT OLD.scope_key OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_cache_entries_retain_identity BEFORE DELETE ON embedding_cache_entries BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_cache_entries_vector_payload_id_detach BEFORE UPDATE ON embedding_cache_entries WHEN NEW.vector_payload_id IS NOT NULL AND NEW.vector_payload_id IS NOT OLD.vector_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_cache_entries_vector_payload_id_unavailable AFTER UPDATE ON embedding_cache_entries WHEN OLD.vector_payload_id IS NOT NULL AND NEW.vector_payload_id IS NULL BEGIN UPDATE embedding_cache_entries SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER embedding_cache_entries_values_insert BEFORE INSERT ON embedding_cache_entries WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER embedding_cache_entries_values_update BEFORE UPDATE ON embedding_cache_entries WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX embedding_cache_entries_compatibility_epoch_fk ON embedding_cache_entries(compatibility_epoch);
--> statement-breakpoint
CREATE INDEX embedding_cache_entries_vector_payload_id_fk ON embedding_cache_entries(vector_payload_id);
--> statement-breakpoint
CREATE TRIGGER index_revision_entries_immutable BEFORE UPDATE ON index_revision_entries WHEN NEW.id IS NOT OLD.id OR NEW.projection_id IS NOT OLD.projection_id OR NEW.chunk_revision_id IS NOT OLD.chunk_revision_id OR NEW.embedding_profile_id IS NOT OLD.embedding_profile_id OR NEW.compatibility_epoch IS NOT OLD.compatibility_epoch OR NEW.physical_index_id IS NOT OLD.physical_index_id OR NEW.actual_input_hash IS NOT OLD.actual_input_hash OR NEW.vec_rowid IS NOT OLD.vec_rowid OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_revision_entries_retain_identity BEFORE DELETE ON index_revision_entries BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_revision_entries_values_insert BEFORE INSERT ON index_revision_entries WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_revision_entries_values_update BEFORE UPDATE ON index_revision_entries WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX index_revision_entries_projection_id_fk ON index_revision_entries(projection_id);
--> statement-breakpoint
CREATE INDEX index_revision_entries_chunk_revision_id_fk ON index_revision_entries(chunk_revision_id);
--> statement-breakpoint
CREATE INDEX index_revision_entries_embedding_profile_id_fk ON index_revision_entries(embedding_profile_id);
--> statement-breakpoint
CREATE INDEX index_revision_entries_compatibility_epoch_fk ON index_revision_entries(compatibility_epoch);
--> statement-breakpoint
CREATE TRIGGER lexical_index_catalog_immutable BEFORE UPDATE ON lexical_index_catalog WHEN NEW.id IS NOT OLD.id OR NEW.generation IS NOT OLD.generation OR NEW.schema_hash IS NOT OLD.schema_hash OR NEW.serialization_version IS NOT OLD.serialization_version OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER lexical_index_catalog_retain_identity BEFORE DELETE ON lexical_index_catalog BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER lexical_index_catalog_values_insert BEFORE INSERT ON lexical_index_catalog WHEN (NEW.generation IS NOT NULL AND (typeof(NEW.generation) != 'integer' OR NEW.generation < 0 OR NEW.generation > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER lexical_index_catalog_values_update BEFORE UPDATE ON lexical_index_catalog WHEN (NEW.generation IS NOT NULL AND (typeof(NEW.generation) != 'integer' OR NEW.generation < 0 OR NEW.generation > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER lexical_index_entries_immutable BEFORE UPDATE ON lexical_index_entries WHEN NEW.id IS NOT OLD.id OR NEW.lexical_index_id IS NOT OLD.lexical_index_id OR NEW.chunk_revision_id IS NOT OLD.chunk_revision_id OR NEW.serialization_version IS NOT OLD.serialization_version OR NEW.actual_input_hash IS NOT OLD.actual_input_hash OR NEW.fts_rowid IS NOT OLD.fts_rowid OR NEW.identifier_rowid IS NOT OLD.identifier_rowid OR NEW.field_rowid IS NOT OLD.field_rowid OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER lexical_index_entries_retain_identity BEFORE DELETE ON lexical_index_entries BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER lexical_index_entries_values_insert BEFORE INSERT ON lexical_index_entries WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER lexical_index_entries_values_update BEFORE UPDATE ON lexical_index_entries WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX lexical_index_entries_chunk_revision_id_fk ON lexical_index_entries(chunk_revision_id);
--> statement-breakpoint
CREATE TRIGGER index_manifests_immutable BEFORE UPDATE ON index_manifests WHEN NEW.id IS NOT OLD.id OR NEW.base_manifest_id IS NOT OLD.base_manifest_id OR NEW.member_hash IS NOT OLD.member_hash OR NEW.embedding_profile_id IS NOT OLD.embedding_profile_id OR NEW.compatibility_epoch IS NOT OLD.compatibility_epoch OR NEW.lexical_index_id IS NOT OLD.lexical_index_id OR NEW.lexical_binding IS NOT OLD.lexical_binding OR NEW.vector_binding IS NOT OLD.vector_binding OR NEW.strategy_hash IS NOT OLD.strategy_hash OR NEW.purpose IS NOT OLD.purpose OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_manifests_retain_identity BEFORE DELETE ON index_manifests BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_manifests_values_insert BEFORE INSERT ON index_manifests WHEN (NEW.lexical_binding IS NOT NULL AND NOT json_valid(NEW.lexical_binding)) OR (NEW.vector_binding IS NOT NULL AND NOT json_valid(NEW.vector_binding)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_manifests_values_update BEFORE UPDATE ON index_manifests WHEN (NEW.lexical_binding IS NOT NULL AND NOT json_valid(NEW.lexical_binding)) OR (NEW.vector_binding IS NOT NULL AND NOT json_valid(NEW.vector_binding)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX index_manifests_embedding_profile_id_fk ON index_manifests(embedding_profile_id);
--> statement-breakpoint
CREATE INDEX index_manifests_compatibility_epoch_fk ON index_manifests(compatibility_epoch);
--> statement-breakpoint
CREATE INDEX index_manifests_lexical_index_id_fk ON index_manifests(lexical_index_id);
--> statement-breakpoint
CREATE TRIGGER index_manifest_entries_immutable BEFORE UPDATE ON index_manifest_entries WHEN NEW.id IS NOT OLD.id OR NEW.manifest_id IS NOT OLD.manifest_id OR NEW.root_type IS NOT OLD.root_type OR NEW.root_id IS NOT OLD.root_id OR NEW.revision_id IS NOT OLD.revision_id OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_manifest_entries_retain_identity BEFORE DELETE ON index_manifest_entries BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_manifest_entries_values_insert BEFORE INSERT ON index_manifest_entries WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_manifest_entries_values_update BEFORE UPDATE ON index_manifest_entries WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX index_manifest_entries_revision_id_fk ON index_manifest_entries(revision_id);
--> statement-breakpoint
CREATE TRIGGER manifest_projection_members_immutable BEFORE UPDATE ON manifest_projection_members WHEN NEW.id IS NOT OLD.id OR NEW.manifest_id IS NOT OLD.manifest_id OR NEW.index_entry_id IS NOT OLD.index_entry_id OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_projection_members_retain_identity BEFORE DELETE ON manifest_projection_members BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_projection_members_values_insert BEFORE INSERT ON manifest_projection_members WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_projection_members_values_update BEFORE UPDATE ON manifest_projection_members WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX manifest_projection_members_index_entry_id_fk ON manifest_projection_members(index_entry_id);
--> statement-breakpoint
CREATE TRIGGER manifest_lexical_members_immutable BEFORE UPDATE ON manifest_lexical_members WHEN NEW.id IS NOT OLD.id OR NEW.manifest_id IS NOT OLD.manifest_id OR NEW.lexical_entry_id IS NOT OLD.lexical_entry_id OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_lexical_members_retain_identity BEFORE DELETE ON manifest_lexical_members BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_lexical_members_values_insert BEFORE INSERT ON manifest_lexical_members WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_lexical_members_values_update BEFORE UPDATE ON manifest_lexical_members WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX manifest_lexical_members_lexical_entry_id_fk ON manifest_lexical_members(lexical_entry_id);
--> statement-breakpoint
CREATE TRIGGER index_pins_immutable BEFORE UPDATE ON index_pins WHEN NEW.id IS NOT OLD.id OR NEW.manifest_id IS NOT OLD.manifest_id OR NEW.physical_index_id IS NOT OLD.physical_index_id OR NEW.owner_type IS NOT OLD.owner_type OR NEW.owner_id IS NOT OLD.owner_id OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_pins_values_insert BEFORE INSERT ON index_pins WHEN (NEW.expires_at IS NOT NULL AND (typeof(NEW.expires_at) != 'integer' OR NEW.expires_at < 0 OR NEW.expires_at > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_pins_values_update BEFORE UPDATE ON index_pins WHEN (NEW.expires_at IS NOT NULL AND (typeof(NEW.expires_at) != 'integer' OR NEW.expires_at < 0 OR NEW.expires_at > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX index_pins_manifest_id_fk ON index_pins(manifest_id);
--> statement-breakpoint
CREATE INDEX index_pins_physical_index_id_fk ON index_pins(physical_index_id);
--> statement-breakpoint
CREATE TRIGGER active_index_immutable BEFORE UPDATE ON active_index WHEN NEW.key IS NOT OLD.key BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER active_index_retain_identity BEFORE DELETE ON active_index BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER active_index_values_insert BEFORE INSERT ON active_index WHEN (NEW.sequence IS NOT NULL AND (typeof(NEW.sequence) != 'integer' OR NEW.sequence < 0 OR NEW.sequence > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER active_index_values_update BEFORE UPDATE ON active_index WHEN (NEW.sequence IS NOT NULL AND (typeof(NEW.sequence) != 'integer' OR NEW.sequence < 0 OR NEW.sequence > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX active_index_manifest_id_fk ON active_index(manifest_id);
--> statement-breakpoint
CREATE TRIGGER change_previews_immutable BEFORE UPDATE ON change_previews WHEN NEW.id IS NOT OLD.id OR NEW.draft_id IS NOT OLD.draft_id OR NEW.action IS NOT OLD.action OR NEW.base_manifest_id IS NOT OLD.base_manifest_id OR NEW.content_hash IS NOT OLD.content_hash OR NEW.permission_hash IS NOT OLD.permission_hash OR NEW.config_hash IS NOT OLD.config_hash OR NEW.expires_at IS NOT OLD.expires_at OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER change_previews_impact_payload_id_detach BEFORE UPDATE ON change_previews WHEN NEW.impact_payload_id IS NOT NULL AND NEW.impact_payload_id IS NOT OLD.impact_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER change_previews_impact_payload_id_unavailable AFTER UPDATE ON change_previews WHEN OLD.impact_payload_id IS NOT NULL AND NEW.impact_payload_id IS NULL BEGIN UPDATE change_previews SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER change_previews_values_insert BEFORE INSERT ON change_previews WHEN (NEW.expires_at IS NOT NULL AND (typeof(NEW.expires_at) != 'integer' OR NEW.expires_at < 0 OR NEW.expires_at > 9007199254740991)) OR (NEW.consumed_at IS NOT NULL AND (typeof(NEW.consumed_at) != 'integer' OR NEW.consumed_at < 0 OR NEW.consumed_at > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER change_previews_values_update BEFORE UPDATE ON change_previews WHEN (NEW.expires_at IS NOT NULL AND (typeof(NEW.expires_at) != 'integer' OR NEW.expires_at < 0 OR NEW.expires_at > 9007199254740991)) OR (NEW.consumed_at IS NOT NULL AND (typeof(NEW.consumed_at) != 'integer' OR NEW.consumed_at < 0 OR NEW.consumed_at > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX change_previews_draft_id_fk ON change_previews(draft_id);
--> statement-breakpoint
CREATE INDEX change_previews_base_manifest_id_fk ON change_previews(base_manifest_id);
--> statement-breakpoint
CREATE INDEX change_previews_impact_payload_id_fk ON change_previews(impact_payload_id);
--> statement-breakpoint
CREATE TRIGGER health_checks_immutable BEFORE UPDATE ON health_checks WHEN NEW.id IS NOT OLD.id OR NEW.root_type IS NOT OLD.root_type OR NEW.root_id IS NOT OLD.root_id OR NEW.detector_version IS NOT OLD.detector_version OR NEW.checked_at IS NOT OLD.checked_at OR NEW.manifest_id IS NOT OLD.manifest_id OR NEW.result_state IS NOT OLD.result_state OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER health_checks_retain_identity BEFORE DELETE ON health_checks BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER health_checks_values_insert BEFORE INSERT ON health_checks WHEN (NEW.checked_at IS NOT NULL AND (typeof(NEW.checked_at) != 'integer' OR NEW.checked_at < 0 OR NEW.checked_at > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER health_checks_values_update BEFORE UPDATE ON health_checks WHEN (NEW.checked_at IS NOT NULL AND (typeof(NEW.checked_at) != 'integer' OR NEW.checked_at < 0 OR NEW.checked_at > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX health_checks_manifest_id_fk ON health_checks(manifest_id);
--> statement-breakpoint
CREATE TRIGGER health_observations_immutable BEFORE UPDATE ON health_observations WHEN NEW.id IS NOT OLD.id OR NEW.check_id IS NOT OLD.check_id OR NEW.unit_ref IS NOT OLD.unit_ref OR NEW.metric IS NOT OLD.metric OR NEW.value IS NOT OLD.value OR NEW.unit IS NOT OLD.unit OR NEW.denominator IS NOT OLD.denominator OR NEW.reason_code IS NOT OLD.reason_code OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER health_observations_retain_identity BEFORE DELETE ON health_observations BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER health_observations_values_insert BEFORE INSERT ON health_observations WHEN (NEW.unit_ref IS NOT NULL AND NOT json_valid(NEW.unit_ref)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER health_observations_values_update BEFORE UPDATE ON health_observations WHEN (NEW.unit_ref IS NOT NULL AND NOT json_valid(NEW.unit_ref)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX health_observations_check_id_fk ON health_observations(check_id);
--> statement-breakpoint
CREATE TRIGGER health_issues_immutable BEFORE UPDATE ON health_issues WHEN NEW.id IS NOT OLD.id OR NEW.check_id IS NOT OLD.check_id OR NEW.root_type IS NOT OLD.root_type OR NEW.root_id IS NOT OLD.root_id OR NEW.category IS NOT OLD.category OR NEW.severity IS NOT OLD.severity OR NEW.detector_origin IS NOT OLD.detector_origin OR NEW.created_at IS NOT OLD.created_at OR NEW.updated_by IS NOT OLD.updated_by BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER health_issues_retain_identity BEFORE DELETE ON health_issues BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER health_issues_location_payload_id_detach BEFORE UPDATE ON health_issues WHEN NEW.location_payload_id IS NOT NULL AND NEW.location_payload_id IS NOT OLD.location_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER health_issues_basis_payload_id_detach BEFORE UPDATE ON health_issues WHEN NEW.basis_payload_id IS NOT NULL AND NEW.basis_payload_id IS NOT OLD.basis_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER health_issues_location_payload_id_unavailable AFTER UPDATE ON health_issues WHEN OLD.location_payload_id IS NOT NULL AND NEW.location_payload_id IS NULL BEGIN UPDATE health_issues SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER health_issues_basis_payload_id_unavailable AFTER UPDATE ON health_issues WHEN OLD.basis_payload_id IS NOT NULL AND NEW.basis_payload_id IS NULL BEGIN UPDATE health_issues SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER health_issues_values_insert BEFORE INSERT ON health_issues WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) OR (NEW.deleted_at IS NOT NULL AND (typeof(NEW.deleted_at) != 'integer' OR NEW.deleted_at < 0 OR NEW.deleted_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER health_issues_values_update BEFORE UPDATE ON health_issues WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) OR (NEW.deleted_at IS NOT NULL AND (typeof(NEW.deleted_at) != 'integer' OR NEW.deleted_at < 0 OR NEW.deleted_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX health_issues_check_id_fk ON health_issues(check_id);
--> statement-breakpoint
CREATE INDEX health_issues_location_payload_id_fk ON health_issues(location_payload_id);
--> statement-breakpoint
CREATE INDEX health_issues_basis_payload_id_fk ON health_issues(basis_payload_id);
--> statement-breakpoint
CREATE TRIGGER processing_stage_events_immutable BEFORE UPDATE ON processing_stage_events WHEN NEW.id IS NOT OLD.id OR NEW.root_type IS NOT OLD.root_type OR NEW.root_id IS NOT OLD.root_id OR NEW.job_id IS NOT OLD.job_id OR NEW.attempt IS NOT OLD.attempt OR NEW.stage IS NOT OLD.stage OR NEW.status IS NOT OLD.status OR NEW.started_at IS NOT OLD.started_at OR NEW.ended_at IS NOT OLD.ended_at OR NEW.count IS NOT OLD.count OR NEW.reason_code IS NOT OLD.reason_code OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER processing_stage_events_retain_identity BEFORE DELETE ON processing_stage_events BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER processing_stage_events_values_insert BEFORE INSERT ON processing_stage_events WHEN (NEW.attempt IS NOT NULL AND (typeof(NEW.attempt) != 'integer' OR NEW.attempt < 0 OR NEW.attempt > 9007199254740991)) OR (NEW.started_at IS NOT NULL AND (typeof(NEW.started_at) != 'integer' OR NEW.started_at < 0 OR NEW.started_at > 9007199254740991)) OR (NEW.ended_at IS NOT NULL AND (typeof(NEW.ended_at) != 'integer' OR NEW.ended_at < 0 OR NEW.ended_at > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER processing_stage_events_values_update BEFORE UPDATE ON processing_stage_events WHEN (NEW.attempt IS NOT NULL AND (typeof(NEW.attempt) != 'integer' OR NEW.attempt < 0 OR NEW.attempt > 9007199254740991)) OR (NEW.started_at IS NOT NULL AND (typeof(NEW.started_at) != 'integer' OR NEW.started_at < 0 OR NEW.started_at > 9007199254740991)) OR (NEW.ended_at IS NOT NULL AND (typeof(NEW.ended_at) != 'integer' OR NEW.ended_at < 0 OR NEW.ended_at > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_immutable BEFORE UPDATE ON rag_runs WHEN NEW.id IS NOT OLD.id OR NEW.conversation_id IS NOT OLD.conversation_id OR NEW.message_id IS NOT OLD.message_id OR NEW.original_query_hash IS NOT OLD.original_query_hash OR NEW.scope_hash IS NOT OLD.scope_hash OR NEW.manifest_id IS NOT OLD.manifest_id OR NEW.config_hash IS NOT OLD.config_hash OR NEW.parent_run_id IS NOT OLD.parent_run_id OR NEW.intent IS NOT OLD.intent OR NEW.retention IS NOT OLD.retention OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_retain_identity BEFORE DELETE ON rag_runs BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_query_payload_id_detach BEFORE UPDATE ON rag_runs WHEN NEW.query_payload_id IS NOT NULL AND NEW.query_payload_id IS NOT OLD.query_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_query_payload_id_unavailable AFTER UPDATE ON rag_runs WHEN OLD.query_payload_id IS NOT NULL AND NEW.query_payload_id IS NULL BEGIN UPDATE rag_runs SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_values_insert BEFORE INSERT ON rag_runs WHEN (NEW.retention IS NOT NULL AND NOT json_valid(NEW.retention)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_values_update BEFORE UPDATE ON rag_runs WHEN (NEW.retention IS NOT NULL AND NOT json_valid(NEW.retention)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX rag_runs_query_payload_id_fk ON rag_runs(query_payload_id);
--> statement-breakpoint
CREATE INDEX rag_runs_manifest_id_fk ON rag_runs(manifest_id);
--> statement-breakpoint
CREATE TRIGGER rag_stage_events_immutable BEFORE UPDATE ON rag_stage_events WHEN NEW.id IS NOT OLD.id OR NEW.run_id IS NOT OLD.run_id OR NEW.sequence IS NOT OLD.sequence OR NEW.stage IS NOT OLD.stage OR NEW.status IS NOT OLD.status OR NEW.duration_ms IS NOT OLD.duration_ms OR NEW.input_summary IS NOT OLD.input_summary OR NEW.output_summary IS NOT OLD.output_summary OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_stage_events_retain_identity BEFORE DELETE ON rag_stage_events BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_stage_events_values_insert BEFORE INSERT ON rag_stage_events WHEN (NEW.sequence IS NOT NULL AND (typeof(NEW.sequence) != 'integer' OR NEW.sequence < 0 OR NEW.sequence > 9007199254740991)) OR (NEW.input_summary IS NOT NULL AND NOT json_valid(NEW.input_summary)) OR (NEW.output_summary IS NOT NULL AND NOT json_valid(NEW.output_summary)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_stage_events_values_update BEFORE UPDATE ON rag_stage_events WHEN (NEW.sequence IS NOT NULL AND (typeof(NEW.sequence) != 'integer' OR NEW.sequence < 0 OR NEW.sequence > 9007199254740991)) OR (NEW.input_summary IS NOT NULL AND NOT json_valid(NEW.input_summary)) OR (NEW.output_summary IS NOT NULL AND NOT json_valid(NEW.output_summary)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_candidates_immutable BEFORE UPDATE ON rag_candidates WHEN NEW.id IS NOT OLD.id OR NEW.run_id IS NOT OLD.run_id OR NEW.stage IS NOT OLD.stage OR NEW.channel IS NOT OLD.channel OR NEW.chunk_revision_id IS NOT OLD.chunk_revision_id OR NEW.raw_rank IS NOT OLD.raw_rank OR NEW.raw_score IS NOT OLD.raw_score OR NEW.fused_rank IS NOT OLD.fused_rank OR NEW.final_rank IS NOT OLD.final_rank OR NEW.decision IS NOT OLD.decision OR NEW.reason_code IS NOT OLD.reason_code OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_candidates_retain_identity BEFORE DELETE ON rag_candidates BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_candidates_values_insert BEFORE INSERT ON rag_candidates WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_candidates_values_update BEFORE UPDATE ON rag_candidates WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX rag_candidates_run_id_fk ON rag_candidates(run_id);
--> statement-breakpoint
CREATE INDEX rag_candidates_chunk_revision_id_fk ON rag_candidates(chunk_revision_id);
--> statement-breakpoint
CREATE TRIGGER rag_query_plans_immutable BEFORE UPDATE ON rag_query_plans WHEN NEW.id IS NOT OLD.id OR NEW.run_id IS NOT OLD.run_id OR NEW.original_query_hash IS NOT OLD.original_query_hash OR NEW.effective_scope_hash IS NOT OLD.effective_scope_hash OR NEW.planner_version IS NOT OLD.planner_version OR NEW.budget IS NOT OLD.budget OR NEW.stop_reason IS NOT OLD.stop_reason OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_query_plans_retain_identity BEFORE DELETE ON rag_query_plans BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_query_plans_plan_payload_id_detach BEFORE UPDATE ON rag_query_plans WHEN NEW.plan_payload_id IS NOT NULL AND NEW.plan_payload_id IS NOT OLD.plan_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_query_plans_plan_payload_id_unavailable AFTER UPDATE ON rag_query_plans WHEN OLD.plan_payload_id IS NOT NULL AND NEW.plan_payload_id IS NULL BEGIN UPDATE rag_query_plans SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER rag_query_plans_values_insert BEFORE INSERT ON rag_query_plans WHEN (NEW.budget IS NOT NULL AND NOT json_valid(NEW.budget)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_query_plans_values_update BEFORE UPDATE ON rag_query_plans WHEN (NEW.budget IS NOT NULL AND NOT json_valid(NEW.budget)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX rag_query_plans_run_id_fk ON rag_query_plans(run_id);
--> statement-breakpoint
CREATE INDEX rag_query_plans_plan_payload_id_fk ON rag_query_plans(plan_payload_id);
--> statement-breakpoint
CREATE TRIGGER rag_context_plans_immutable BEFORE UPDATE ON rag_context_plans WHEN NEW.id IS NOT OLD.id OR NEW.run_id IS NOT OLD.run_id OR NEW.attempt IS NOT OLD.attempt OR NEW.step IS NOT OLD.step OR NEW.model_profile IS NOT OLD.model_profile OR NEW.token_ledger IS NOT OLD.token_ledger OR NEW.evidence_selection IS NOT OLD.evidence_selection OR NEW.omission IS NOT OLD.omission OR NEW.facet_coverage IS NOT OLD.facet_coverage OR NEW.stop_reason IS NOT OLD.stop_reason OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_context_plans_retain_identity BEFORE DELETE ON rag_context_plans BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_context_plans_values_insert BEFORE INSERT ON rag_context_plans WHEN (NEW.attempt IS NOT NULL AND (typeof(NEW.attempt) != 'integer' OR NEW.attempt < 0 OR NEW.attempt > 9007199254740991)) OR (NEW.step IS NOT NULL AND (typeof(NEW.step) != 'integer' OR NEW.step < 0 OR NEW.step > 9007199254740991)) OR (NEW.model_profile IS NOT NULL AND NOT json_valid(NEW.model_profile)) OR (NEW.token_ledger IS NOT NULL AND NOT json_valid(NEW.token_ledger)) OR (NEW.evidence_selection IS NOT NULL AND NOT json_valid(NEW.evidence_selection)) OR (NEW.omission IS NOT NULL AND NOT json_valid(NEW.omission)) OR (NEW.facet_coverage IS NOT NULL AND NOT json_valid(NEW.facet_coverage)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_context_plans_values_update BEFORE UPDATE ON rag_context_plans WHEN (NEW.attempt IS NOT NULL AND (typeof(NEW.attempt) != 'integer' OR NEW.attempt < 0 OR NEW.attempt > 9007199254740991)) OR (NEW.step IS NOT NULL AND (typeof(NEW.step) != 'integer' OR NEW.step < 0 OR NEW.step > 9007199254740991)) OR (NEW.model_profile IS NOT NULL AND NOT json_valid(NEW.model_profile)) OR (NEW.token_ledger IS NOT NULL AND NOT json_valid(NEW.token_ledger)) OR (NEW.evidence_selection IS NOT NULL AND NOT json_valid(NEW.evidence_selection)) OR (NEW.omission IS NOT NULL AND NOT json_valid(NEW.omission)) OR (NEW.facet_coverage IS NOT NULL AND NOT json_valid(NEW.facet_coverage)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER model_evidence_attempts_immutable BEFORE UPDATE ON model_evidence_attempts WHEN NEW.id IS NOT OLD.id OR NEW.run_id IS NOT OLD.run_id OR NEW.attempt IS NOT OLD.attempt OR NEW.step IS NOT OLD.step OR NEW.context_plan_id IS NOT OLD.context_plan_id OR NEW.protocol IS NOT OLD.protocol OR NEW.model_profile IS NOT OLD.model_profile OR NEW.ordered_evidence_refs IS NOT OLD.ordered_evidence_refs OR NEW.evidence_digest IS NOT OLD.evidence_digest OR NEW.budget IS NOT OLD.budget OR NEW.truncation IS NOT OLD.truncation OR NEW.send_status IS NOT OLD.send_status OR NEW.http_status IS NOT OLD.http_status OR NEW.capture_state IS NOT OLD.capture_state OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER model_evidence_attempts_retain_identity BEFORE DELETE ON model_evidence_attempts BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER model_evidence_attempts_values_insert BEFORE INSERT ON model_evidence_attempts WHEN (NEW.attempt IS NOT NULL AND (typeof(NEW.attempt) != 'integer' OR NEW.attempt < 0 OR NEW.attempt > 9007199254740991)) OR (NEW.step IS NOT NULL AND (typeof(NEW.step) != 'integer' OR NEW.step < 0 OR NEW.step > 9007199254740991)) OR (NEW.model_profile IS NOT NULL AND NOT json_valid(NEW.model_profile)) OR (NEW.ordered_evidence_refs IS NOT NULL AND NOT json_valid(NEW.ordered_evidence_refs)) OR (NEW.budget IS NOT NULL AND NOT json_valid(NEW.budget)) OR (NEW.truncation IS NOT NULL AND NOT json_valid(NEW.truncation)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER model_evidence_attempts_values_update BEFORE UPDATE ON model_evidence_attempts WHEN (NEW.attempt IS NOT NULL AND (typeof(NEW.attempt) != 'integer' OR NEW.attempt < 0 OR NEW.attempt > 9007199254740991)) OR (NEW.step IS NOT NULL AND (typeof(NEW.step) != 'integer' OR NEW.step < 0 OR NEW.step > 9007199254740991)) OR (NEW.model_profile IS NOT NULL AND NOT json_valid(NEW.model_profile)) OR (NEW.ordered_evidence_refs IS NOT NULL AND NOT json_valid(NEW.ordered_evidence_refs)) OR (NEW.budget IS NOT NULL AND NOT json_valid(NEW.budget)) OR (NEW.truncation IS NOT NULL AND NOT json_valid(NEW.truncation)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX model_evidence_attempts_context_plan_id_fk ON model_evidence_attempts(context_plan_id);
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_immutable BEFORE UPDATE ON evidence_snapshots WHEN NEW.id IS NOT OLD.id OR NEW.vault_id IS NOT OLD.vault_id OR NEW.root_type IS NOT OLD.root_type OR NEW.root_id IS NOT OLD.root_id OR NEW.revision_id IS NOT OLD.revision_id OR NEW.view IS NOT OLD.view OR NEW.spans IS NOT OLD.spans OR NEW.content_hash IS NOT OLD.content_hash OR NEW.trust IS NOT OLD.trust OR NEW.provenance IS NOT OLD.provenance OR NEW.navigation_target IS NOT OLD.navigation_target OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_retain_identity BEFORE DELETE ON evidence_snapshots BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_body_payload_id_detach BEFORE UPDATE ON evidence_snapshots WHEN NEW.body_payload_id IS NOT NULL AND NEW.body_payload_id IS NOT OLD.body_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_auxiliary_payload_id_detach BEFORE UPDATE ON evidence_snapshots WHEN NEW.auxiliary_payload_id IS NOT NULL AND NEW.auxiliary_payload_id IS NOT OLD.auxiliary_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_body_payload_id_unavailable AFTER UPDATE ON evidence_snapshots WHEN OLD.body_payload_id IS NOT NULL AND NEW.body_payload_id IS NULL BEGIN UPDATE evidence_snapshots SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_auxiliary_payload_id_unavailable AFTER UPDATE ON evidence_snapshots WHEN OLD.auxiliary_payload_id IS NOT NULL AND NEW.auxiliary_payload_id IS NULL BEGIN UPDATE evidence_snapshots SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_values_insert BEFORE INSERT ON evidence_snapshots WHEN (NEW.spans IS NOT NULL AND NOT json_valid(NEW.spans)) OR (NEW.provenance IS NOT NULL AND NOT json_valid(NEW.provenance)) OR (NEW.navigation_target IS NOT NULL AND NOT json_valid(NEW.navigation_target)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_values_update BEFORE UPDATE ON evidence_snapshots WHEN (NEW.spans IS NOT NULL AND NOT json_valid(NEW.spans)) OR (NEW.provenance IS NOT NULL AND NOT json_valid(NEW.provenance)) OR (NEW.navigation_target IS NOT NULL AND NOT json_valid(NEW.navigation_target)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX evidence_snapshots_revision_id_fk ON evidence_snapshots(revision_id);
--> statement-breakpoint
CREATE INDEX evidence_snapshots_body_payload_id_fk ON evidence_snapshots(body_payload_id);
--> statement-breakpoint
CREATE INDEX evidence_snapshots_auxiliary_payload_id_fk ON evidence_snapshots(auxiliary_payload_id);
--> statement-breakpoint
CREATE TRIGGER evidence_bundles_immutable BEFORE UPDATE ON evidence_bundles WHEN NEW.id IS NOT OLD.id OR NEW.content_hash IS NOT OLD.content_hash OR NEW.relations IS NOT OLD.relations OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundles_retain_identity BEFORE DELETE ON evidence_bundles BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundles_values_insert BEFORE INSERT ON evidence_bundles WHEN (NEW.relations IS NOT NULL AND NOT json_valid(NEW.relations)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundles_values_update BEFORE UPDATE ON evidence_bundles WHEN (NEW.relations IS NOT NULL AND NOT json_valid(NEW.relations)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundle_members_immutable BEFORE UPDATE ON evidence_bundle_members WHEN NEW.id IS NOT OLD.id OR NEW.bundle_id IS NOT OLD.bundle_id OR NEW.evidence_id IS NOT OLD.evidence_id OR NEW.ordinal IS NOT OLD.ordinal OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundle_members_retain_identity BEFORE DELETE ON evidence_bundle_members BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundle_members_values_insert BEFORE INSERT ON evidence_bundle_members WHEN (NEW.ordinal IS NOT NULL AND (typeof(NEW.ordinal) != 'integer' OR NEW.ordinal < 0 OR NEW.ordinal > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundle_members_values_update BEFORE UPDATE ON evidence_bundle_members WHEN (NEW.ordinal IS NOT NULL AND (typeof(NEW.ordinal) != 'integer' OR NEW.ordinal < 0 OR NEW.ordinal > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX evidence_bundle_members_evidence_id_fk ON evidence_bundle_members(evidence_id);
--> statement-breakpoint
CREATE TRIGGER citation_entries_immutable BEFORE UPDATE ON citation_entries WHEN NEW.id IS NOT OLD.id OR NEW.scope_type IS NOT OLD.scope_type OR NEW.scope_id IS NOT OLD.scope_id OR NEW.citation_no IS NOT OLD.citation_no OR NEW.evidence_id IS NOT OLD.evidence_id OR NEW.bundle_id IS NOT OLD.bundle_id OR NEW.content_hash IS NOT OLD.content_hash OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER citation_entries_retain_identity BEFORE DELETE ON citation_entries BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER citation_entries_values_insert BEFORE INSERT ON citation_entries WHEN (NEW.citation_no IS NOT NULL AND (typeof(NEW.citation_no) != 'integer' OR NEW.citation_no < 0 OR NEW.citation_no > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER citation_entries_values_update BEFORE UPDATE ON citation_entries WHEN (NEW.citation_no IS NOT NULL AND (typeof(NEW.citation_no) != 'integer' OR NEW.citation_no < 0 OR NEW.citation_no > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX citation_entries_evidence_id_fk ON citation_entries(evidence_id);
--> statement-breakpoint
CREATE INDEX citation_entries_bundle_id_fk ON citation_entries(bundle_id);
--> statement-breakpoint
CREATE TRIGGER citation_send_members_immutable BEFORE UPDATE ON citation_send_members WHEN NEW.id IS NOT OLD.id OR NEW.citation_entry_id IS NOT OLD.citation_entry_id OR NEW.attempt_id IS NOT OLD.attempt_id OR NEW.step IS NOT OLD.step OR NEW.send_state IS NOT OLD.send_state OR NEW.content_hash IS NOT OLD.content_hash OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER citation_send_members_retain_identity BEFORE DELETE ON citation_send_members BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER citation_send_members_values_insert BEFORE INSERT ON citation_send_members WHEN (NEW.step IS NOT NULL AND (typeof(NEW.step) != 'integer' OR NEW.step < 0 OR NEW.step > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER citation_send_members_values_update BEFORE UPDATE ON citation_send_members WHEN (NEW.step IS NOT NULL AND (typeof(NEW.step) != 'integer' OR NEW.step < 0 OR NEW.step > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX citation_send_members_attempt_id_fk ON citation_send_members(attempt_id);
--> statement-breakpoint
CREATE TRIGGER answer_evidence_links_immutable BEFORE UPDATE ON answer_evidence_links WHEN NEW.id IS NOT OLD.id OR NEW.message_id IS NOT OLD.message_id OR NEW.citation_entry_id IS NOT OLD.citation_entry_id OR NEW.run_id IS NOT OLD.run_id OR NEW.attempt_id IS NOT OLD.attempt_id OR NEW.revision_id IS NOT OLD.revision_id OR NEW.chunk_revision_id IS NOT OLD.chunk_revision_id OR NEW.text_hash IS NOT OLD.text_hash OR NEW.coverage_state IS NOT OLD.coverage_state OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER answer_evidence_links_retain_identity BEFORE DELETE ON answer_evidence_links BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER answer_evidence_links_location_payload_id_detach BEFORE UPDATE ON answer_evidence_links WHEN NEW.location_payload_id IS NOT NULL AND NEW.location_payload_id IS NOT OLD.location_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER answer_evidence_links_location_payload_id_unavailable AFTER UPDATE ON answer_evidence_links WHEN OLD.location_payload_id IS NOT NULL AND NEW.location_payload_id IS NULL BEGIN UPDATE answer_evidence_links SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER answer_evidence_links_values_insert BEFORE INSERT ON answer_evidence_links WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER answer_evidence_links_values_update BEFORE UPDATE ON answer_evidence_links WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX answer_evidence_links_citation_entry_id_fk ON answer_evidence_links(citation_entry_id);
--> statement-breakpoint
CREATE INDEX answer_evidence_links_run_id_fk ON answer_evidence_links(run_id);
--> statement-breakpoint
CREATE INDEX answer_evidence_links_attempt_id_fk ON answer_evidence_links(attempt_id);
--> statement-breakpoint
CREATE INDEX answer_evidence_links_revision_id_fk ON answer_evidence_links(revision_id);
--> statement-breakpoint
CREATE INDEX answer_evidence_links_chunk_revision_id_fk ON answer_evidence_links(chunk_revision_id);
--> statement-breakpoint
CREATE INDEX answer_evidence_links_location_payload_id_fk ON answer_evidence_links(location_payload_id);
--> statement-breakpoint
CREATE TRIGGER answer_feedback_immutable BEFORE UPDATE ON answer_feedback WHEN NEW.id IS NOT OLD.id OR NEW.message_id IS NOT OLD.message_id OR NEW.run_id IS NOT OLD.run_id OR NEW.type IS NOT OLD.type OR NEW.evidence_refs IS NOT OLD.evidence_refs OR NEW.issue_id IS NOT OLD.issue_id OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_retain_identity BEFORE DELETE ON answer_feedback BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_note_payload_id_detach BEFORE UPDATE ON answer_feedback WHEN NEW.note_payload_id IS NOT NULL AND NEW.note_payload_id IS NOT OLD.note_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_note_payload_id_unavailable AFTER UPDATE ON answer_feedback WHEN OLD.note_payload_id IS NOT NULL AND NEW.note_payload_id IS NULL BEGIN UPDATE answer_feedback SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_values_insert BEFORE INSERT ON answer_feedback WHEN (NEW.evidence_refs IS NOT NULL AND NOT json_valid(NEW.evidence_refs)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_values_update BEFORE UPDATE ON answer_feedback WHEN (NEW.evidence_refs IS NOT NULL AND NOT json_valid(NEW.evidence_refs)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX answer_feedback_run_id_fk ON answer_feedback(run_id);
--> statement-breakpoint
CREATE INDEX answer_feedback_note_payload_id_fk ON answer_feedback(note_payload_id);
--> statement-breakpoint
CREATE INDEX answer_feedback_issue_id_fk ON answer_feedback(issue_id);
--> statement-breakpoint
CREATE TRIGGER artifact_dependencies_immutable BEFORE UPDATE ON artifact_dependencies WHEN NEW.id IS NOT OLD.id OR NEW.artifact_ref IS NOT OLD.artifact_ref OR NEW.parent_evidence_id IS NOT OLD.parent_evidence_id OR NEW.parent_artifact_ref IS NOT OLD.parent_artifact_ref OR NEW.purpose IS NOT OLD.purpose OR NEW.authorization_context IS NOT OLD.authorization_context OR NEW.policy_epoch IS NOT OLD.policy_epoch OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER artifact_dependencies_retain_identity BEFORE DELETE ON artifact_dependencies BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER artifact_dependencies_values_insert BEFORE INSERT ON artifact_dependencies WHEN (NEW.artifact_ref IS NOT NULL AND NOT json_valid(NEW.artifact_ref)) OR (NEW.parent_artifact_ref IS NOT NULL AND NOT json_valid(NEW.parent_artifact_ref)) OR (NEW.authorization_context IS NOT NULL AND NOT json_valid(NEW.authorization_context)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER artifact_dependencies_values_update BEFORE UPDATE ON artifact_dependencies WHEN (NEW.artifact_ref IS NOT NULL AND NOT json_valid(NEW.artifact_ref)) OR (NEW.parent_artifact_ref IS NOT NULL AND NOT json_valid(NEW.parent_artifact_ref)) OR (NEW.authorization_context IS NOT NULL AND NOT json_valid(NEW.authorization_context)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER safe_audit_payloads_immutable BEFORE UPDATE ON safe_audit_payloads WHEN NEW.id IS NOT OLD.id OR NEW.agent_audit_id IS NOT OLD.agent_audit_id OR NEW.schema_version IS NOT OLD.schema_version OR NEW.action IS NOT OLD.action OR NEW.result IS NOT OLD.result OR NEW.count IS NOT OLD.count OR NEW.duration_ms IS NOT OLD.duration_ms OR NEW.safe_ref IS NOT OLD.safe_ref OR NEW.error_code IS NOT OLD.error_code OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER safe_audit_payloads_retain_identity BEFORE DELETE ON safe_audit_payloads BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER safe_audit_payloads_values_insert BEFORE INSERT ON safe_audit_payloads WHEN (NEW.safe_ref IS NOT NULL AND NOT json_valid(NEW.safe_ref)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER safe_audit_payloads_values_update BEFORE UPDATE ON safe_audit_payloads WHEN (NEW.safe_ref IS NOT NULL AND NOT json_valid(NEW.safe_ref)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_datasets_immutable BEFORE UPDATE ON eval_datasets WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at OR NEW.updated_by IS NOT OLD.updated_by BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_datasets_retain_identity BEFORE DELETE ON eval_datasets BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_datasets_values_insert BEFORE INSERT ON eval_datasets WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) OR (NEW.deleted_at IS NOT NULL AND (typeof(NEW.deleted_at) != 'integer' OR NEW.deleted_at < 0 OR NEW.deleted_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_datasets_values_update BEFORE UPDATE ON eval_datasets WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) OR (NEW.deleted_at IS NOT NULL AND (typeof(NEW.deleted_at) != 'integer' OR NEW.deleted_at < 0 OR NEW.deleted_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_dataset_versions_immutable BEFORE UPDATE ON eval_dataset_versions WHEN OLD.frozen_at IS NOT NULL AND (NEW.id IS NOT OLD.id OR NEW.dataset_id IS NOT OLD.dataset_id OR NEW.version IS NOT OLD.version OR NEW.collection_hash IS NOT OLD.collection_hash OR NEW.state IS NOT OLD.state OR NEW.frozen_at IS NOT OLD.frozen_at OR NEW.annotation_provenance IS NOT OLD.annotation_provenance OR NEW.created_at IS NOT OLD.created_at) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_dataset_versions_retain_identity BEFORE DELETE ON eval_dataset_versions BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_dataset_versions_values_insert BEFORE INSERT ON eval_dataset_versions WHEN (NEW.frozen_at IS NOT NULL AND (typeof(NEW.frozen_at) != 'integer' OR NEW.frozen_at < 0 OR NEW.frozen_at > 9007199254740991)) OR (NEW.annotation_provenance IS NOT NULL AND NOT json_valid(NEW.annotation_provenance)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_dataset_versions_values_update BEFORE UPDATE ON eval_dataset_versions WHEN (NEW.frozen_at IS NOT NULL AND (typeof(NEW.frozen_at) != 'integer' OR NEW.frozen_at < 0 OR NEW.frozen_at > 9007199254740991)) OR (NEW.annotation_provenance IS NOT NULL AND NOT json_valid(NEW.annotation_provenance)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_cases_immutable BEFORE UPDATE ON eval_cases WHEN EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=OLD.version_id AND v.frozen_at IS NOT NULL) AND (NEW.id IS NOT OLD.id OR NEW.version_id IS NOT OLD.version_id OR NEW.scenario IS NOT OLD.scenario OR NEW.format IS NOT OLD.format OR NEW.scope IS NOT OLD.scope OR NEW.expected_atom_refs IS NOT OLD.expected_atom_refs OR NEW.must_pass IS NOT OLD.must_pass OR NEW.author IS NOT OLD.author OR NEW.status IS NOT OLD.status OR NEW.created_at IS NOT OLD.created_at) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_cases_retain_identity BEFORE DELETE ON eval_cases WHEN EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=OLD.version_id AND v.frozen_at IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_cases_question_payload_id_detach BEFORE UPDATE ON eval_cases WHEN EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=OLD.version_id AND v.frozen_at IS NOT NULL) AND (NEW.question_payload_id IS NOT NULL AND NEW.question_payload_id IS NOT OLD.question_payload_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_cases_expected_answer_payload_id_detach BEFORE UPDATE ON eval_cases WHEN EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=OLD.version_id AND v.frozen_at IS NOT NULL) AND (NEW.expected_answer_payload_id IS NOT NULL AND NEW.expected_answer_payload_id IS NOT OLD.expected_answer_payload_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_cases_question_payload_id_unavailable AFTER UPDATE ON eval_cases WHEN OLD.question_payload_id IS NOT NULL AND NEW.question_payload_id IS NULL BEGIN UPDATE eval_cases SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER eval_cases_expected_answer_payload_id_unavailable AFTER UPDATE ON eval_cases WHEN OLD.expected_answer_payload_id IS NOT NULL AND NEW.expected_answer_payload_id IS NULL BEGIN UPDATE eval_cases SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER eval_cases_values_insert BEFORE INSERT ON eval_cases WHEN (NEW.scope IS NOT NULL AND NOT json_valid(NEW.scope)) OR (NEW.expected_atom_refs IS NOT NULL AND NOT json_valid(NEW.expected_atom_refs)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_cases_values_update BEFORE UPDATE ON eval_cases WHEN (NEW.scope IS NOT NULL AND NOT json_valid(NEW.scope)) OR (NEW.expected_atom_refs IS NOT NULL AND NOT json_valid(NEW.expected_atom_refs)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX eval_cases_version_id_fk ON eval_cases(version_id);
--> statement-breakpoint
CREATE INDEX eval_cases_question_payload_id_fk ON eval_cases(question_payload_id);
--> statement-breakpoint
CREATE INDEX eval_cases_expected_answer_payload_id_fk ON eval_cases(expected_answer_payload_id);
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_immutable BEFORE UPDATE ON eval_evidence_atoms WHEN EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=OLD.dataset_version_id AND v.frozen_at IS NOT NULL) AND (NEW.id IS NOT OLD.id OR NEW.dataset_version_id IS NOT OLD.dataset_version_id OR NEW.source_key IS NOT OLD.source_key OR NEW.root_type IS NOT OLD.root_type OR NEW.root_id IS NOT OLD.root_id OR NEW.original_hash IS NOT OLD.original_hash OR NEW.native_spans IS NOT OLD.native_spans OR NEW.units IS NOT OLD.units OR NEW.equivalence_policy IS NOT OLD.equivalence_policy OR NEW.human_origin IS NOT OLD.human_origin OR NEW.created_at IS NOT OLD.created_at) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_retain_identity BEFORE DELETE ON eval_evidence_atoms WHEN EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=OLD.dataset_version_id AND v.frozen_at IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_assertion_payload_id_detach BEFORE UPDATE ON eval_evidence_atoms WHEN EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=OLD.dataset_version_id AND v.frozen_at IS NOT NULL) AND (NEW.assertion_payload_id IS NOT NULL AND NEW.assertion_payload_id IS NOT OLD.assertion_payload_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_required_context_payload_id_detach BEFORE UPDATE ON eval_evidence_atoms WHEN EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=OLD.dataset_version_id AND v.frozen_at IS NOT NULL) AND (NEW.required_context_payload_id IS NOT NULL AND NEW.required_context_payload_id IS NOT OLD.required_context_payload_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_equivalence_payload_id_detach BEFORE UPDATE ON eval_evidence_atoms WHEN EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=OLD.dataset_version_id AND v.frozen_at IS NOT NULL) AND (NEW.equivalence_payload_id IS NOT NULL AND NEW.equivalence_payload_id IS NOT OLD.equivalence_payload_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_human_basis_payload_id_detach BEFORE UPDATE ON eval_evidence_atoms WHEN EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=OLD.dataset_version_id AND v.frozen_at IS NOT NULL) AND (NEW.human_basis_payload_id IS NOT NULL AND NEW.human_basis_payload_id IS NOT OLD.human_basis_payload_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_assertion_payload_id_unavailable AFTER UPDATE ON eval_evidence_atoms WHEN OLD.assertion_payload_id IS NOT NULL AND NEW.assertion_payload_id IS NULL BEGIN UPDATE eval_evidence_atoms SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_required_context_payload_id_unavailable AFTER UPDATE ON eval_evidence_atoms WHEN OLD.required_context_payload_id IS NOT NULL AND NEW.required_context_payload_id IS NULL BEGIN UPDATE eval_evidence_atoms SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_equivalence_payload_id_unavailable AFTER UPDATE ON eval_evidence_atoms WHEN OLD.equivalence_payload_id IS NOT NULL AND NEW.equivalence_payload_id IS NULL BEGIN UPDATE eval_evidence_atoms SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_human_basis_payload_id_unavailable AFTER UPDATE ON eval_evidence_atoms WHEN OLD.human_basis_payload_id IS NOT NULL AND NEW.human_basis_payload_id IS NULL BEGIN UPDATE eval_evidence_atoms SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_values_insert BEFORE INSERT ON eval_evidence_atoms WHEN (NEW.native_spans IS NOT NULL AND NOT json_valid(NEW.native_spans)) OR (NEW.units IS NOT NULL AND NOT json_valid(NEW.units)) OR (NEW.equivalence_policy IS NOT NULL AND NOT json_valid(NEW.equivalence_policy)) OR (NEW.human_origin IS NOT NULL AND NOT json_valid(NEW.human_origin)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_values_update BEFORE UPDATE ON eval_evidence_atoms WHEN (NEW.native_spans IS NOT NULL AND NOT json_valid(NEW.native_spans)) OR (NEW.units IS NOT NULL AND NOT json_valid(NEW.units)) OR (NEW.equivalence_policy IS NOT NULL AND NOT json_valid(NEW.equivalence_policy)) OR (NEW.human_origin IS NOT NULL AND NOT json_valid(NEW.human_origin)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX eval_evidence_atoms_dataset_version_id_fk ON eval_evidence_atoms(dataset_version_id);
--> statement-breakpoint
CREATE INDEX eval_evidence_atoms_assertion_payload_id_fk ON eval_evidence_atoms(assertion_payload_id);
--> statement-breakpoint
CREATE INDEX eval_evidence_atoms_required_context_payload_id_fk ON eval_evidence_atoms(required_context_payload_id);
--> statement-breakpoint
CREATE INDEX eval_evidence_atoms_equivalence_payload_id_fk ON eval_evidence_atoms(equivalence_payload_id);
--> statement-breakpoint
CREATE INDEX eval_evidence_atoms_human_basis_payload_id_fk ON eval_evidence_atoms(human_basis_payload_id);
--> statement-breakpoint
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
CREATE TRIGGER eval_expected_matrix_immutable BEFORE UPDATE ON eval_expected_matrix WHEN NEW.id IS NOT OLD.id OR NEW.plan_id IS NOT OLD.plan_id OR NEW.dataset_version_id IS NOT OLD.dataset_version_id OR NEW.case_id IS NOT OLD.case_id OR NEW.configuration_id IS NOT OLD.configuration_id OR NEW.repetition IS NOT OLD.repetition OR NEW.source_bindings IS NOT OLD.source_bindings OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_expected_matrix_retain_identity BEFORE DELETE ON eval_expected_matrix BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_expected_matrix_values_insert BEFORE INSERT ON eval_expected_matrix WHEN (NEW.repetition IS NOT NULL AND (typeof(NEW.repetition) != 'integer' OR NEW.repetition < 0 OR NEW.repetition > 9007199254740991)) OR (NEW.source_bindings IS NOT NULL AND NOT json_valid(NEW.source_bindings)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_expected_matrix_values_update BEFORE UPDATE ON eval_expected_matrix WHEN (NEW.repetition IS NOT NULL AND (typeof(NEW.repetition) != 'integer' OR NEW.repetition < 0 OR NEW.repetition > 9007199254740991)) OR (NEW.source_bindings IS NOT NULL AND NOT json_valid(NEW.source_bindings)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX eval_expected_matrix_dataset_version_id_fk ON eval_expected_matrix(dataset_version_id);
--> statement-breakpoint
CREATE INDEX eval_expected_matrix_case_id_fk ON eval_expected_matrix(case_id);
--> statement-breakpoint
CREATE TRIGGER eval_runs_immutable BEFORE UPDATE ON eval_runs WHEN NEW.id IS NOT OLD.id OR NEW.eval_plan_id IS NOT OLD.eval_plan_id OR NEW.parser_version IS NOT OLD.parser_version OR NEW.metric_version IS NOT OLD.metric_version OR NEW.budget IS NOT OLD.budget OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_runs_retain_identity BEFORE DELETE ON eval_runs BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_runs_values_insert BEFORE INSERT ON eval_runs WHEN (NEW.budget IS NOT NULL AND NOT json_valid(NEW.budget)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_runs_values_update BEFORE UPDATE ON eval_runs WHEN (NEW.budget IS NOT NULL AND NOT json_valid(NEW.budget)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX eval_runs_eval_plan_id_fk ON eval_runs(eval_plan_id);
--> statement-breakpoint
CREATE TRIGGER eval_execution_attempts_immutable BEFORE UPDATE ON eval_execution_attempts WHEN NEW.id IS NOT OLD.id OR NEW.run_id IS NOT OLD.run_id OR NEW.matrix_cell_id IS NOT OLD.matrix_cell_id OR NEW.attempt IS NOT OLD.attempt OR NEW.status IS NOT OLD.status OR NEW.trace_refs IS NOT OLD.trace_refs OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_execution_attempts_retain_identity BEFORE DELETE ON eval_execution_attempts BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_execution_attempts_values_insert BEFORE INSERT ON eval_execution_attempts WHEN (NEW.attempt IS NOT NULL AND (typeof(NEW.attempt) != 'integer' OR NEW.attempt < 0 OR NEW.attempt > 9007199254740991)) OR (NEW.trace_refs IS NOT NULL AND NOT json_valid(NEW.trace_refs)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_execution_attempts_values_update BEFORE UPDATE ON eval_execution_attempts WHEN (NEW.attempt IS NOT NULL AND (typeof(NEW.attempt) != 'integer' OR NEW.attempt < 0 OR NEW.attempt > 9007199254740991)) OR (NEW.trace_refs IS NOT NULL AND NOT json_valid(NEW.trace_refs)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX eval_execution_attempts_matrix_cell_id_fk ON eval_execution_attempts(matrix_cell_id);
--> statement-breakpoint
CREATE TRIGGER eval_scoring_attempts_immutable BEFORE UPDATE ON eval_scoring_attempts WHEN NEW.id IS NOT OLD.id OR NEW.execution_attempt_id IS NOT OLD.execution_attempt_id OR NEW.attempt IS NOT OLD.attempt OR NEW.judge_type IS NOT OLD.judge_type OR NEW.judge_profile IS NOT OLD.judge_profile OR NEW.metric_version IS NOT OLD.metric_version OR NEW.status IS NOT OLD.status OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_attempts_retain_identity BEFORE DELETE ON eval_scoring_attempts BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_attempts_values_insert BEFORE INSERT ON eval_scoring_attempts WHEN (NEW.attempt IS NOT NULL AND (typeof(NEW.attempt) != 'integer' OR NEW.attempt < 0 OR NEW.attempt > 9007199254740991)) OR (NEW.judge_profile IS NOT NULL AND NOT json_valid(NEW.judge_profile)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_attempts_values_update BEFORE UPDATE ON eval_scoring_attempts WHEN (NEW.attempt IS NOT NULL AND (typeof(NEW.attempt) != 'integer' OR NEW.attempt < 0 OR NEW.attempt > 9007199254740991)) OR (NEW.judge_profile IS NOT NULL AND NOT json_valid(NEW.judge_profile)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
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
CREATE TRIGGER eval_metric_results_immutable BEFORE UPDATE ON eval_metric_results WHEN NEW.id IS NOT OLD.id OR NEW.run_id IS NOT OLD.run_id OR NEW.metric_version IS NOT OLD.metric_version OR NEW.eligible_n IS NOT OLD.eligible_n OR NEW.frozen_n IS NOT OLD.frozen_n OR NEW.attempted_n IS NOT OLD.attempted_n OR NEW.completed_n IS NOT OLD.completed_n OR NEW.valid_n IS NOT OLD.valid_n OR NEW.failed_n IS NOT OLD.failed_n OR NEW.unscored_n IS NOT OLD.unscored_n OR NEW.invalidated_n IS NOT OLD.invalidated_n OR NEW.excluded_by_policy_n IS NOT OLD.excluded_by_policy_n OR NEW.official_value IS NOT OLD.official_value OR NEW.diagnostic_partial IS NOT OLD.diagnostic_partial OR NEW.reason_code IS NOT OLD.reason_code OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_metric_results_retain_identity BEFORE DELETE ON eval_metric_results BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_metric_results_values_insert BEFORE INSERT ON eval_metric_results WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_metric_results_values_update BEFORE UPDATE ON eval_metric_results WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX eval_metric_results_run_id_fk ON eval_metric_results(run_id);
--> statement-breakpoint
CREATE TRIGGER quality_gate_policies_immutable BEFORE UPDATE ON quality_gate_policies WHEN NEW.id IS NOT OLD.id OR NEW.policy_version IS NOT OLD.policy_version OR NEW.mandatory_checks IS NOT OLD.mandatory_checks OR NEW.must_pass_case_rules IS NOT OLD.must_pass_case_rules OR NEW.scenario_thresholds IS NOT OLD.scenario_thresholds OR NEW.sample_rules IS NOT OLD.sample_rules OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER quality_gate_policies_retain_identity BEFORE DELETE ON quality_gate_policies BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER quality_gate_policies_values_insert BEFORE INSERT ON quality_gate_policies WHEN (NEW.mandatory_checks IS NOT NULL AND NOT json_valid(NEW.mandatory_checks)) OR (NEW.must_pass_case_rules IS NOT NULL AND NOT json_valid(NEW.must_pass_case_rules)) OR (NEW.scenario_thresholds IS NOT NULL AND NOT json_valid(NEW.scenario_thresholds)) OR (NEW.sample_rules IS NOT NULL AND NOT json_valid(NEW.sample_rules)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER quality_gate_policies_values_update BEFORE UPDATE ON quality_gate_policies WHEN (NEW.mandatory_checks IS NOT NULL AND NOT json_valid(NEW.mandatory_checks)) OR (NEW.must_pass_case_rules IS NOT NULL AND NOT json_valid(NEW.must_pass_case_rules)) OR (NEW.scenario_thresholds IS NOT NULL AND NOT json_valid(NEW.scenario_thresholds)) OR (NEW.sample_rules IS NOT NULL AND NOT json_valid(NEW.sample_rules)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER quality_gate_runs_immutable BEFORE UPDATE ON quality_gate_runs WHEN NEW.id IS NOT OLD.id OR NEW.policy_id IS NOT OLD.policy_id OR NEW.eval_run_id IS NOT OLD.eval_run_id OR NEW.`values` IS NOT OLD.`values` OR NEW.denominators IS NOT OLD.denominators OR NEW.decision IS NOT OLD.decision OR NEW.reasons IS NOT OLD.reasons OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER quality_gate_runs_retain_identity BEFORE DELETE ON quality_gate_runs BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER quality_gate_runs_values_insert BEFORE INSERT ON quality_gate_runs WHEN (NEW.`values` IS NOT NULL AND NOT json_valid(NEW.`values`)) OR (NEW.denominators IS NOT NULL AND NOT json_valid(NEW.denominators)) OR (NEW.reasons IS NOT NULL AND NOT json_valid(NEW.reasons)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER quality_gate_runs_values_update BEFORE UPDATE ON quality_gate_runs WHEN (NEW.`values` IS NOT NULL AND NOT json_valid(NEW.`values`)) OR (NEW.denominators IS NOT NULL AND NOT json_valid(NEW.denominators)) OR (NEW.reasons IS NOT NULL AND NOT json_valid(NEW.reasons)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX quality_gate_runs_policy_id_fk ON quality_gate_runs(policy_id);
--> statement-breakpoint
CREATE INDEX quality_gate_runs_eval_run_id_fk ON quality_gate_runs(eval_run_id);
--> statement-breakpoint
CREATE TRIGGER index_publications_immutable BEFORE UPDATE ON index_publications WHEN NEW.id IS NOT OLD.id OR NEW.from_manifest_id IS NOT OLD.from_manifest_id OR NEW.to_manifest_id IS NOT OLD.to_manifest_id OR NEW.gate_run_id IS NOT OLD.gate_run_id OR NEW.preview_id IS NOT OLD.preview_id OR NEW.actor IS NOT OLD.actor OR NEW.reason IS NOT OLD.reason OR NEW.rollback_of IS NOT OLD.rollback_of OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_publications_retain_identity BEFORE DELETE ON index_publications BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_publications_reason_payload_id_detach BEFORE UPDATE ON index_publications WHEN NEW.reason_payload_id IS NOT NULL AND NEW.reason_payload_id IS NOT OLD.reason_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_publications_reason_payload_id_unavailable AFTER UPDATE ON index_publications WHEN OLD.reason_payload_id IS NOT NULL AND NEW.reason_payload_id IS NULL BEGIN UPDATE index_publications SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER index_publications_values_insert BEFORE INSERT ON index_publications WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_publications_values_update BEFORE UPDATE ON index_publications WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX index_publications_from_manifest_id_fk ON index_publications(from_manifest_id);
--> statement-breakpoint
CREATE INDEX index_publications_to_manifest_id_fk ON index_publications(to_manifest_id);
--> statement-breakpoint
CREATE INDEX index_publications_gate_run_id_fk ON index_publications(gate_run_id);
--> statement-breakpoint
CREATE INDEX index_publications_preview_id_fk ON index_publications(preview_id);
--> statement-breakpoint
CREATE INDEX index_publications_reason_payload_id_fk ON index_publications(reason_payload_id);
--> statement-breakpoint
CREATE TRIGGER index_candidate_decisions_immutable BEFORE UPDATE ON index_candidate_decisions WHEN NEW.id IS NOT OLD.id OR NEW.candidate_manifest_id IS NOT OLD.candidate_manifest_id OR NEW.action IS NOT OLD.action OR NEW.from_state IS NOT OLD.from_state OR NEW.to_state IS NOT OLD.to_state OR NEW.preview_id IS NOT OLD.preview_id OR NEW.actor IS NOT OLD.actor OR NEW.reason IS NOT OLD.reason OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_candidate_decisions_retain_identity BEFORE DELETE ON index_candidate_decisions BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_candidate_decisions_reason_payload_id_detach BEFORE UPDATE ON index_candidate_decisions WHEN NEW.reason_payload_id IS NOT NULL AND NEW.reason_payload_id IS NOT OLD.reason_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_candidate_decisions_reason_payload_id_unavailable AFTER UPDATE ON index_candidate_decisions WHEN OLD.reason_payload_id IS NOT NULL AND NEW.reason_payload_id IS NULL BEGIN UPDATE index_candidate_decisions SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER index_candidate_decisions_values_insert BEFORE INSERT ON index_candidate_decisions WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_candidate_decisions_values_update BEFORE UPDATE ON index_candidate_decisions WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX index_candidate_decisions_candidate_manifest_id_fk ON index_candidate_decisions(candidate_manifest_id);
--> statement-breakpoint
CREATE INDEX index_candidate_decisions_preview_id_fk ON index_candidate_decisions(preview_id);
--> statement-breakpoint
CREATE INDEX index_candidate_decisions_reason_payload_id_fk ON index_candidate_decisions(reason_payload_id);
--> statement-breakpoint
CREATE TRIGGER knowledge_lineage_immutable BEFORE UPDATE ON knowledge_lineage WHEN NEW.id IS NOT OLD.id OR NEW.from_ref IS NOT OLD.from_ref OR NEW.to_ref IS NOT OLD.to_ref OR NEW.relation IS NOT OLD.relation OR NEW.revision_id IS NOT OLD.revision_id OR NEW.basis IS NOT OLD.basis OR NEW.validation IS NOT OLD.validation OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_lineage_retain_identity BEFORE DELETE ON knowledge_lineage BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_lineage_values_insert BEFORE INSERT ON knowledge_lineage WHEN (NEW.from_ref IS NOT NULL AND NOT json_valid(NEW.from_ref)) OR (NEW.to_ref IS NOT NULL AND NOT json_valid(NEW.to_ref)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_lineage_values_update BEFORE UPDATE ON knowledge_lineage WHEN (NEW.from_ref IS NOT NULL AND NOT json_valid(NEW.from_ref)) OR (NEW.to_ref IS NOT NULL AND NOT json_valid(NEW.to_ref)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX knowledge_lineage_revision_id_fk ON knowledge_lineage(revision_id);
--> statement-breakpoint
CREATE TRIGGER claim_reviews_immutable BEFORE UPDATE ON claim_reviews WHEN NEW.id IS NOT OLD.id OR NEW.evidence_refs IS NOT OLD.evidence_refs OR NEW.effective_time IS NOT OLD.effective_time OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER claim_reviews_retain_identity BEFORE DELETE ON claim_reviews BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER claim_reviews_claim_payload_id_detach BEFORE UPDATE ON claim_reviews WHEN NEW.claim_payload_id IS NOT NULL AND NEW.claim_payload_id IS NOT OLD.claim_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER claim_reviews_condition_payload_id_detach BEFORE UPDATE ON claim_reviews WHEN NEW.condition_payload_id IS NOT NULL AND NEW.condition_payload_id IS NOT OLD.condition_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER claim_reviews_machine_suggestion_payload_id_detach BEFORE UPDATE ON claim_reviews WHEN NEW.machine_suggestion_payload_id IS NOT NULL AND NEW.machine_suggestion_payload_id IS NOT OLD.machine_suggestion_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER claim_reviews_human_conclusion_payload_id_detach BEFORE UPDATE ON claim_reviews WHEN NEW.human_conclusion_payload_id IS NOT NULL AND NEW.human_conclusion_payload_id IS NOT OLD.human_conclusion_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER claim_reviews_claim_payload_id_unavailable AFTER UPDATE ON claim_reviews WHEN OLD.claim_payload_id IS NOT NULL AND NEW.claim_payload_id IS NULL BEGIN UPDATE claim_reviews SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER claim_reviews_condition_payload_id_unavailable AFTER UPDATE ON claim_reviews WHEN OLD.condition_payload_id IS NOT NULL AND NEW.condition_payload_id IS NULL BEGIN UPDATE claim_reviews SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER claim_reviews_machine_suggestion_payload_id_unavailable AFTER UPDATE ON claim_reviews WHEN OLD.machine_suggestion_payload_id IS NOT NULL AND NEW.machine_suggestion_payload_id IS NULL BEGIN UPDATE claim_reviews SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER claim_reviews_human_conclusion_payload_id_unavailable AFTER UPDATE ON claim_reviews WHEN OLD.human_conclusion_payload_id IS NOT NULL AND NEW.human_conclusion_payload_id IS NULL BEGIN UPDATE claim_reviews SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER claim_reviews_values_insert BEFORE INSERT ON claim_reviews WHEN (NEW.evidence_refs IS NOT NULL AND NOT json_valid(NEW.evidence_refs)) OR (NEW.effective_time IS NOT NULL AND NOT json_valid(NEW.effective_time)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER claim_reviews_values_update BEFORE UPDATE ON claim_reviews WHEN (NEW.evidence_refs IS NOT NULL AND NOT json_valid(NEW.evidence_refs)) OR (NEW.effective_time IS NOT NULL AND NOT json_valid(NEW.effective_time)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX claim_reviews_claim_payload_id_fk ON claim_reviews(claim_payload_id);
--> statement-breakpoint
CREATE INDEX claim_reviews_condition_payload_id_fk ON claim_reviews(condition_payload_id);
--> statement-breakpoint
CREATE INDEX claim_reviews_machine_suggestion_payload_id_fk ON claim_reviews(machine_suggestion_payload_id);
--> statement-breakpoint
CREATE INDEX claim_reviews_human_conclusion_payload_id_fk ON claim_reviews(human_conclusion_payload_id);
--> statement-breakpoint
CREATE TRIGGER conflict_groups_immutable BEFORE UPDATE ON conflict_groups WHEN NEW.id IS NOT OLD.id OR NEW.claim_refs IS NOT OLD.claim_refs OR NEW.evidence_refs IS NOT OLD.evidence_refs OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER conflict_groups_retain_identity BEFORE DELETE ON conflict_groups BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER conflict_groups_condition_payload_id_detach BEFORE UPDATE ON conflict_groups WHEN NEW.condition_payload_id IS NOT NULL AND NEW.condition_payload_id IS NOT OLD.condition_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER conflict_groups_machine_suggestion_payload_id_detach BEFORE UPDATE ON conflict_groups WHEN NEW.machine_suggestion_payload_id IS NOT NULL AND NEW.machine_suggestion_payload_id IS NOT OLD.machine_suggestion_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER conflict_groups_human_conclusion_payload_id_detach BEFORE UPDATE ON conflict_groups WHEN NEW.human_conclusion_payload_id IS NOT NULL AND NEW.human_conclusion_payload_id IS NOT OLD.human_conclusion_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER conflict_groups_condition_payload_id_unavailable AFTER UPDATE ON conflict_groups WHEN OLD.condition_payload_id IS NOT NULL AND NEW.condition_payload_id IS NULL BEGIN UPDATE conflict_groups SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER conflict_groups_machine_suggestion_payload_id_unavailable AFTER UPDATE ON conflict_groups WHEN OLD.machine_suggestion_payload_id IS NOT NULL AND NEW.machine_suggestion_payload_id IS NULL BEGIN UPDATE conflict_groups SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER conflict_groups_human_conclusion_payload_id_unavailable AFTER UPDATE ON conflict_groups WHEN OLD.human_conclusion_payload_id IS NOT NULL AND NEW.human_conclusion_payload_id IS NULL BEGIN UPDATE conflict_groups SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER conflict_groups_values_insert BEFORE INSERT ON conflict_groups WHEN (NEW.claim_refs IS NOT NULL AND NOT json_valid(NEW.claim_refs)) OR (NEW.evidence_refs IS NOT NULL AND NOT json_valid(NEW.evidence_refs)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER conflict_groups_values_update BEFORE UPDATE ON conflict_groups WHEN (NEW.claim_refs IS NOT NULL AND NOT json_valid(NEW.claim_refs)) OR (NEW.evidence_refs IS NOT NULL AND NOT json_valid(NEW.evidence_refs)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX conflict_groups_condition_payload_id_fk ON conflict_groups(condition_payload_id);
--> statement-breakpoint
CREATE INDEX conflict_groups_machine_suggestion_payload_id_fk ON conflict_groups(machine_suggestion_payload_id);
--> statement-breakpoint
CREATE INDEX conflict_groups_human_conclusion_payload_id_fk ON conflict_groups(human_conclusion_payload_id);
--> statement-breakpoint
CREATE TRIGGER similarity_groups_immutable BEFORE UPDATE ON similarity_groups WHEN NEW.id IS NOT OLD.id OR NEW.member_refs IS NOT OLD.member_refs OR NEW.type IS NOT OLD.type OR NEW.similarity IS NOT OLD.similarity OR NEW.time_condition IS NOT OLD.time_condition OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_groups_retain_identity BEFORE DELETE ON similarity_groups BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_groups_values_insert BEFORE INSERT ON similarity_groups WHEN (NEW.member_refs IS NOT NULL AND NOT json_valid(NEW.member_refs)) OR (NEW.time_condition IS NOT NULL AND NOT json_valid(NEW.time_condition)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_groups_values_update BEFORE UPDATE ON similarity_groups WHEN (NEW.member_refs IS NOT NULL AND NOT json_valid(NEW.member_refs)) OR (NEW.time_condition IS NOT NULL AND NOT json_valid(NEW.time_condition)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_candidates_immutable BEFORE UPDATE ON knowledge_gap_candidates WHEN NEW.id IS NOT OLD.id OR NEW.authorized_query_refs IS NOT OLD.authorized_query_refs OR NEW.evidence_coverage IS NOT OLD.evidence_coverage OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_candidates_retain_identity BEFORE DELETE ON knowledge_gap_candidates BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_candidates_topic_payload_id_detach BEFORE UPDATE ON knowledge_gap_candidates WHEN NEW.topic_payload_id IS NOT NULL AND NEW.topic_payload_id IS NOT OLD.topic_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_candidates_topic_payload_id_unavailable AFTER UPDATE ON knowledge_gap_candidates WHEN OLD.topic_payload_id IS NOT NULL AND NEW.topic_payload_id IS NULL BEGIN UPDATE knowledge_gap_candidates SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_candidates_values_insert BEFORE INSERT ON knowledge_gap_candidates WHEN (NEW.authorized_query_refs IS NOT NULL AND NOT json_valid(NEW.authorized_query_refs)) OR (NEW.evidence_coverage IS NOT NULL AND NOT json_valid(NEW.evidence_coverage)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_candidates_values_update BEFORE UPDATE ON knowledge_gap_candidates WHEN (NEW.authorized_query_refs IS NOT NULL AND NOT json_valid(NEW.authorized_query_refs)) OR (NEW.evidence_coverage IS NOT NULL AND NOT json_valid(NEW.evidence_coverage)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX knowledge_gap_candidates_topic_payload_id_fk ON knowledge_gap_candidates(topic_payload_id);
--> statement-breakpoint
CREATE TRIGGER legacy_representation_mappings_immutable BEFORE UPDATE ON legacy_representation_mappings WHEN NEW.id IS NOT OLD.id OR NEW.legacy_type IS NOT OLD.legacy_type OR NEW.legacy_id IS NOT OLD.legacy_id OR NEW.revision_id IS NOT OLD.revision_id OR NEW.chunk_revision_id IS NOT OLD.chunk_revision_id OR NEW.unit_id IS NOT OLD.unit_id OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER legacy_representation_mappings_retain_identity BEFORE DELETE ON legacy_representation_mappings BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER legacy_representation_mappings_values_insert BEFORE INSERT ON legacy_representation_mappings WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER legacy_representation_mappings_values_update BEFORE UPDATE ON legacy_representation_mappings WHEN (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX legacy_representation_mappings_revision_id_fk ON legacy_representation_mappings(revision_id);
--> statement-breakpoint
CREATE INDEX legacy_representation_mappings_chunk_revision_id_fk ON legacy_representation_mappings(chunk_revision_id);
--> statement-breakpoint
CREATE TRIGGER derived_payloads_hash BEFORE INSERT ON derived_payloads WHEN length(NEW.content_hash)!=64 OR rag_sha256(NEW.bytes)!=NEW.content_hash OR length(NEW.scope_key)=0 BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER profile_dimensions BEFORE INSERT ON embedding_profiles WHEN NEW.output_dimension<1 OR NEW.output_dimension>8192 OR NEW.distance_metric NOT IN ('cosine','l2','l1') OR json_extract(NEW.profile,'$.outputDimension') IS NOT NEW.output_dimension OR json_extract(NEW.profile,'$.distanceMetric') IS NOT NEW.distance_metric BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER revision_root BEFORE INSERT ON representation_revisions WHEN NEW.root_type NOT IN ('note','source') OR (NEW.parent_revision_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM representation_revisions p WHERE p.id=NEW.parent_revision_id AND p.root_type=NEW.root_type AND p.root_id=NEW.root_id)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER units_parent BEFORE INSERT ON representation_units WHEN NEW.parent_unit_id IS NOT NULL AND (NEW.parent_unit_id=NEW.unit_id OR NOT EXISTS (SELECT 1 FROM representation_units p WHERE p.revision_id=NEW.revision_id AND p.unit_id=NEW.parent_unit_id)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER chunks_parent BEFORE INSERT ON retrieval_chunk_revisions WHEN NEW.parent_chunk_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM retrieval_chunk_revisions p JOIN representation_revisions r ON r.id=p.revision_id JOIN representation_revisions n ON n.id=NEW.revision_id WHERE p.id=NEW.parent_chunk_id AND r.root_type=n.root_type AND r.root_id=n.root_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER constraint_root BEFORE INSERT ON manual_unit_constraints WHEN NOT EXISTS (SELECT 1 FROM representation_revisions r JOIN representation_drafts d ON d.base_revision_id=r.id WHERE r.id=NEW.revision_id AND r.root_type=NEW.root_type AND r.root_id=NEW.root_id AND d.id=NEW.draft_id AND d.edit_sequence=NEW.edit_sequence) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER projection_revision BEFORE INSERT ON retrieval_projections WHEN NOT EXISTS (SELECT 1 FROM retrieval_chunk_revisions c WHERE c.id=NEW.chunk_revision_id AND c.revision_id=NEW.revision_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER catalog_profile BEFORE INSERT ON vector_index_catalog WHEN NOT EXISTS (SELECT 1 FROM embedding_profiles p JOIN embedding_compatibility_epochs e ON e.profile_id=p.id WHERE p.id=NEW.embedding_profile_id AND e.id=NEW.compatibility_epoch AND p.output_dimension=NEW.dimension AND p.distance_metric=NEW.metric) OR NEW.table_name NOT GLOB 'rag_vec_[0-9a-f]*' OR length(NEW.table_name)!=40 OR substr(NEW.table_name,9) GLOB '*[^0-9a-f]*' BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER cache_epoch BEFORE INSERT ON embedding_cache_entries WHEN NOT EXISTS (SELECT 1 FROM embedding_compatibility_epochs e WHERE e.id=NEW.compatibility_epoch AND e.profile_id=NEW.embedding_profile_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER physical_membership BEFORE INSERT ON index_revision_entries WHEN NOT EXISTS (SELECT 1 FROM retrieval_projections p JOIN vector_index_catalog v ON v.embedding_profile_id=p.embedding_profile_id WHERE p.id=NEW.projection_id AND p.chunk_revision_id=NEW.chunk_revision_id AND p.embedding_profile_id=NEW.embedding_profile_id AND p.actual_input_hash=NEW.actual_input_hash AND v.id=NEW.physical_index_id AND v.compatibility_epoch=NEW.compatibility_epoch) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER lexical_serialization BEFORE INSERT ON lexical_index_entries WHEN NOT EXISTS (SELECT 1 FROM lexical_index_catalog l WHERE l.id=NEW.lexical_index_id AND l.serialization_version=NEW.serialization_version) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_binding BEFORE INSERT ON index_manifests WHEN (NEW.embedding_profile_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM embedding_compatibility_epochs e WHERE e.id=NEW.compatibility_epoch AND e.profile_id=NEW.embedding_profile_id)) OR (json_extract(NEW.vector_binding,'$.state') IS NOT 'vector_unavailable' AND NOT EXISTS (SELECT 1 FROM vector_index_catalog v WHERE v.id=json_extract(NEW.vector_binding,'$.physicalIndexId') AND v.embedding_profile_id=NEW.embedding_profile_id AND v.compatibility_epoch=NEW.compatibility_epoch AND v.generation=json_extract(NEW.vector_binding,'$.generation') AND v.schema_hash=json_extract(NEW.vector_binding,'$.schemaHash') AND v.embedding_profile_id=json_extract(NEW.vector_binding,'$.profileId') AND v.compatibility_epoch=json_extract(NEW.vector_binding,'$.compatibilityEpoch'))) OR (NEW.lexical_index_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM lexical_index_catalog l WHERE l.id=NEW.lexical_index_id AND l.id=json_extract(NEW.lexical_binding,'$.lexicalIndexId') AND l.generation=json_extract(NEW.lexical_binding,'$.generation') AND l.schema_hash=json_extract(NEW.lexical_binding,'$.schemaHash') AND l.serialization_version=json_extract(NEW.lexical_binding,'$.serializationVersion'))) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_root BEFORE INSERT ON index_manifest_entries WHEN NOT EXISTS (SELECT 1 FROM representation_revisions r WHERE r.id=NEW.revision_id AND r.root_type=NEW.root_type AND r.root_id=NEW.root_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_projection_members_binding BEFORE INSERT ON manifest_projection_members WHEN NOT EXISTS (SELECT 1 FROM index_revision_entries e JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id JOIN index_manifest_entries roots ON roots.revision_id=c.revision_id JOIN index_manifests m ON m.id=roots.manifest_id WHERE e.id=NEW.index_entry_id AND m.id=NEW.manifest_id AND e.physical_index_id=json_extract(m.vector_binding,'$.physicalIndexId')) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_lexical_members_binding BEFORE INSERT ON manifest_lexical_members WHEN NOT EXISTS (SELECT 1 FROM lexical_index_entries e JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id JOIN index_manifest_entries roots ON roots.revision_id=c.revision_id JOIN index_manifests m ON m.id=roots.manifest_id WHERE e.id=NEW.lexical_entry_id AND m.id=NEW.manifest_id AND e.lexical_index_id=m.lexical_index_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_manifest_entries_sealed BEFORE INSERT ON index_manifest_entries WHEN NOT EXISTS (SELECT 1 FROM index_manifests m WHERE m.id=NEW.manifest_id AND m.state IN ('building','legacy_staged')) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_projection_members_sealed BEFORE INSERT ON manifest_projection_members WHEN NOT EXISTS (SELECT 1 FROM index_manifests m WHERE m.id=NEW.manifest_id AND m.state IN ('building','legacy_staged')) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_lexical_members_sealed BEFORE INSERT ON manifest_lexical_members WHEN NOT EXISTS (SELECT 1 FROM index_manifests m WHERE m.id=NEW.manifest_id AND m.state IN ('building','legacy_staged')) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER active_key BEFORE INSERT ON active_index WHEN NEW.key!='retrieval' OR NEW.sequence<1 BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER active_sequence BEFORE UPDATE ON active_index WHEN NEW.sequence!=OLD.sequence+1 BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER preview_ttl BEFORE INSERT ON change_previews WHEN NEW.expires_at!=NEW.created_at+600000 BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER observation_unknown BEFORE INSERT ON health_observations WHEN NEW.value IS NULL AND (NEW.reason_code IS NULL OR NEW.reason_code='') BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER inventory_unknown BEFORE INSERT ON source_content_inventory WHEN (NEW.denominator IS NULL AND NEW.reason_code IS NULL) OR (NEW.denominator IS NOT NULL AND NEW.denominator<0) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_root BEFORE INSERT ON evidence_snapshots WHEN NEW.trust!='data' OR NOT EXISTS (SELECT 1 FROM representation_revisions r WHERE r.id=NEW.revision_id AND r.root_type=NEW.root_type AND r.root_id=NEW.root_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER citation_target BEFORE INSERT ON citation_entries WHEN (NEW.evidence_id IS NULL)=(NEW.bundle_id IS NULL) OR NEW.citation_no<1 OR NEW.scope_type NOT IN ('message','artifact') OR EXISTS (SELECT 1 FROM citation_entries c WHERE c.scope_type=NEW.scope_type AND c.scope_id=NEW.scope_id AND c.citation_no>=NEW.citation_no) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER citation_retired BEFORE UPDATE ON citation_entries WHEN OLD.retired=1 AND NEW.retired!=1 BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER send_hash BEFORE INSERT ON citation_send_members WHEN NOT EXISTS (SELECT 1 FROM citation_entries c WHERE c.id=NEW.citation_entry_id AND c.content_hash=NEW.content_hash) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER dependency_parent BEFORE INSERT ON artifact_dependencies WHEN (NEW.parent_evidence_id IS NULL)=(NEW.parent_artifact_ref IS NULL) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_cases_frozen BEFORE INSERT ON eval_cases WHEN EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=NEW.version_id AND v.frozen_at IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_frozen BEFORE INSERT ON eval_evidence_atoms WHEN EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=NEW.dataset_version_id AND v.frozen_at IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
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
CREATE TRIGGER execution_matrix BEFORE INSERT ON eval_execution_attempts WHEN NOT EXISTS (SELECT 1 FROM eval_runs r JOIN eval_expected_matrix m ON m.plan_id=r.eval_plan_id WHERE r.id=NEW.run_id AND m.id=NEW.matrix_cell_id) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER result_attempts BEFORE INSERT ON eval_case_results WHEN NOT EXISTS (SELECT 1 FROM eval_execution_attempts e JOIN eval_scoring_attempts s ON s.execution_attempt_id=e.id WHERE e.id=NEW.execution_attempt_id AND s.id=NEW.scoring_attempt_id AND e.run_id=NEW.run_id AND e.matrix_cell_id=NEW.matrix_cell_id) OR (NEW.effective_score IS NULL AND NEW.reason_code IS NULL) OR NEW.case_verdict NOT IN ('pass','fail','unscored','invalidated') BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER metric_incomplete BEFORE INSERT ON eval_metric_results WHEN NEW.official_value IS NOT NULL AND (NEW.completed_n!=NEW.frozen_n OR NEW.valid_n!=NEW.frozen_n OR NEW.unscored_n>0 OR NEW.invalidated_n>0) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE VIRTUAL TABLE rag_lexical_fts USING fts5(text, identifiers, fields, content='', contentless_delete=1, tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER purge_chunk_terms AFTER UPDATE ON retrieval_chunk_revisions WHEN OLD.body_payload_id IS NOT NULL AND NEW.body_payload_id IS NULL BEGIN DELETE FROM rag_lexical_fts WHERE rowid IN (SELECT fts_rowid FROM lexical_index_entries WHERE chunk_revision_id=NEW.id); UPDATE lexical_index_entries SET state='unavailable', reason_code='PAYLOAD_PURGED' WHERE chunk_revision_id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER payload_vector_erasure_guard BEFORE DELETE ON derived_payloads WHEN EXISTS (
  SELECT 1 FROM retrieval_chunk_revisions c JOIN index_revision_entries e ON e.chunk_revision_id=c.id
  WHERE c.body_payload_id=OLD.id AND e.state='ready'
) BEGIN SELECT RAISE(ABORT, 'VECTOR_ERASURE_REQUIRED'); END;
--> statement-breakpoint
CREATE TRIGGER unit_body_scope BEFORE INSERT ON representation_units WHEN NEW.body_payload_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM derived_payloads p JOIN representation_revisions r ON r.id=NEW.revision_id
  WHERE p.id=NEW.body_payload_id AND p.content_hash=NEW.content_hash AND json_extract(p.scope_key,'$[0]')=r.root_type AND json_extract(p.scope_key,'$[1]')=r.root_id
) BEGIN SELECT RAISE(ABORT, 'PAYLOAD_SCOPE_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER chunk_body_scope BEFORE INSERT ON retrieval_chunk_revisions WHEN NEW.body_payload_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM derived_payloads p JOIN representation_revisions r ON r.id=NEW.revision_id
  WHERE p.id=NEW.body_payload_id AND p.content_hash=NEW.content_hash AND json_extract(p.scope_key,'$[0]')=r.root_type AND json_extract(p.scope_key,'$[1]')=r.root_id
) BEGIN SELECT RAISE(ABORT, 'PAYLOAD_SCOPE_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_member_hash BEFORE UPDATE ON index_manifests
WHEN OLD.state IN ('building','legacy_staged') AND NEW.state NOT IN ('building','legacy_staged','failed','canceled','rejected','rejecting')
AND NEW.member_hash IS NOT rag_sha256(json_object(
  'lexicalBinding',json(NEW.lexical_binding),'vectorBinding',json(NEW.vector_binding),
  'roots',json((SELECT json_group_array(json_object('rootType',root_type,'rootId',root_id,'revisionId',revision_id)) FROM (SELECT * FROM index_manifest_entries WHERE manifest_id=NEW.id ORDER BY root_type,root_id))),
  'projections',json((SELECT json_group_array(index_entry_id) FROM (SELECT index_entry_id FROM manifest_projection_members WHERE manifest_id=NEW.id ORDER BY index_entry_id))),
  'lexical',json((SELECT json_group_array(lexical_entry_id) FROM (SELECT lexical_entry_id FROM manifest_lexical_members WHERE manifest_id=NEW.id ORDER BY lexical_entry_id)))
)) BEGIN SELECT RAISE(ABORT, 'MANIFEST_MEMBER_HASH_MISMATCH'); END;

--> statement-breakpoint
CREATE TRIGGER payload_scope_shape BEFORE INSERT ON derived_payloads WHEN typeof(NEW.bytes)!='blob' OR NOT json_valid(NEW.scope_key)
OR json_array_length(NEW.scope_key)!=3 OR json_extract(NEW.scope_key,'$[0]') NOT IN ('note','source','run','dataset_version','artifact')
OR length(json_extract(NEW.scope_key,'$[1]'))=0 OR length(json_extract(NEW.scope_key,'$[2]'))=0
BEGIN SELECT RAISE(ABORT, 'PAYLOAD_SCOPE_INVALID'); END;
-- Positional metadata excludes inline body fields; producer-specific allowlists still apply.

--> statement-breakpoint
CREATE TRIGGER derived_payloads_stable_id BEFORE UPDATE ON derived_payloads WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER parser_profiles_stable_id BEFORE UPDATE ON parser_profiles WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER embedding_profiles_stable_id BEFORE UPDATE ON embedding_profiles WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER embedding_compatibility_policies_stable_id BEFORE UPDATE ON embedding_compatibility_policies WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER embedding_compatibility_epochs_stable_id BEFORE UPDATE ON embedding_compatibility_epochs WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER representation_revisions_stable_id BEFORE UPDATE ON representation_revisions WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER parser_artifacts_stable_id BEFORE UPDATE ON parser_artifacts WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER representation_units_stable_id BEFORE UPDATE ON representation_units WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER retrieval_chunk_revisions_stable_id BEFORE UPDATE ON retrieval_chunk_revisions WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER retrieval_chunk_revisions_ordered_span_refs_no_body_insert BEFORE INSERT ON retrieval_chunk_revisions WHEN EXISTS (SELECT 1 FROM json_tree(NEW.ordered_span_refs) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER retrieval_chunk_revisions_ordered_span_refs_no_body_update BEFORE UPDATE ON retrieval_chunk_revisions WHEN EXISTS (SELECT 1 FROM json_tree(NEW.ordered_span_refs) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER source_content_inventory_stable_id BEFORE UPDATE ON source_content_inventory WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER source_content_inventory_native_spans_no_body_insert BEFORE INSERT ON source_content_inventory WHEN EXISTS (SELECT 1 FROM json_tree(NEW.native_spans) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER source_content_inventory_native_spans_no_body_update BEFORE UPDATE ON source_content_inventory WHEN EXISTS (SELECT 1 FROM json_tree(NEW.native_spans) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER representation_drafts_stable_id BEFORE UPDATE ON representation_drafts WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER manual_unit_constraints_stable_id BEFORE UPDATE ON manual_unit_constraints WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER manual_unit_constraints_from_to_refs_no_body_insert BEFORE INSERT ON manual_unit_constraints WHEN EXISTS (SELECT 1 FROM json_tree(NEW.from_to_refs) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER manual_unit_constraints_from_to_refs_no_body_update BEFORE UPDATE ON manual_unit_constraints WHEN EXISTS (SELECT 1 FROM json_tree(NEW.from_to_refs) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER manual_unit_constraints_anchors_no_body_insert BEFORE INSERT ON manual_unit_constraints WHEN EXISTS (SELECT 1 FROM json_tree(NEW.anchors) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER manual_unit_constraints_anchors_no_body_update BEFORE UPDATE ON manual_unit_constraints WHEN EXISTS (SELECT 1 FROM json_tree(NEW.anchors) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER override_rebase_decisions_stable_id BEFORE UPDATE ON override_rebase_decisions WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER override_rebase_decisions_candidate_anchor_mappings_no_body_insert BEFORE INSERT ON override_rebase_decisions WHEN EXISTS (SELECT 1 FROM json_tree(NEW.candidate_anchor_mappings) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER override_rebase_decisions_candidate_anchor_mappings_no_body_update BEFORE UPDATE ON override_rebase_decisions WHEN EXISTS (SELECT 1 FROM json_tree(NEW.candidate_anchor_mappings) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER retrieval_projections_stable_id BEFORE UPDATE ON retrieval_projections WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER retrieval_projections_encoding_spans_no_body_insert BEFORE INSERT ON retrieval_projections WHEN EXISTS (SELECT 1 FROM json_tree(NEW.encoding_spans) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER retrieval_projections_encoding_spans_no_body_update BEFORE UPDATE ON retrieval_projections WHEN EXISTS (SELECT 1 FROM json_tree(NEW.encoding_spans) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER retrieval_projections_ordered_source_spans_no_body_insert BEFORE INSERT ON retrieval_projections WHEN EXISTS (SELECT 1 FROM json_tree(NEW.ordered_source_spans) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER retrieval_projections_ordered_source_spans_no_body_update BEFORE UPDATE ON retrieval_projections WHEN EXISTS (SELECT 1 FROM json_tree(NEW.ordered_source_spans) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER retrieval_projections_context_refs_no_body_insert BEFORE INSERT ON retrieval_projections WHEN EXISTS (SELECT 1 FROM json_tree(NEW.context_refs) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER retrieval_projections_context_refs_no_body_update BEFORE UPDATE ON retrieval_projections WHEN EXISTS (SELECT 1 FROM json_tree(NEW.context_refs) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER vector_index_catalog_stable_id BEFORE UPDATE ON vector_index_catalog WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER embedding_cache_entries_stable_id BEFORE UPDATE ON embedding_cache_entries WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER index_revision_entries_stable_id BEFORE UPDATE ON index_revision_entries WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER lexical_index_catalog_stable_id BEFORE UPDATE ON lexical_index_catalog WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER lexical_index_entries_stable_id BEFORE UPDATE ON lexical_index_entries WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER index_manifests_stable_id BEFORE UPDATE ON index_manifests WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER index_manifest_entries_stable_id BEFORE UPDATE ON index_manifest_entries WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER manifest_projection_members_stable_id BEFORE UPDATE ON manifest_projection_members WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER manifest_lexical_members_stable_id BEFORE UPDATE ON manifest_lexical_members WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER index_pins_stable_id BEFORE UPDATE ON index_pins WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER change_previews_stable_id BEFORE UPDATE ON change_previews WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER health_checks_stable_id BEFORE UPDATE ON health_checks WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER health_observations_stable_id BEFORE UPDATE ON health_observations WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER health_issues_stable_id BEFORE UPDATE ON health_issues WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER processing_stage_events_stable_id BEFORE UPDATE ON processing_stage_events WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER rag_runs_stable_id BEFORE UPDATE ON rag_runs WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER rag_stage_events_stable_id BEFORE UPDATE ON rag_stage_events WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER rag_candidates_stable_id BEFORE UPDATE ON rag_candidates WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER rag_query_plans_stable_id BEFORE UPDATE ON rag_query_plans WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER rag_context_plans_stable_id BEFORE UPDATE ON rag_context_plans WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER model_evidence_attempts_stable_id BEFORE UPDATE ON model_evidence_attempts WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_stable_id BEFORE UPDATE ON evidence_snapshots WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_spans_no_body_insert BEFORE INSERT ON evidence_snapshots WHEN EXISTS (SELECT 1 FROM json_tree(NEW.spans) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_spans_no_body_update BEFORE UPDATE ON evidence_snapshots WHEN EXISTS (SELECT 1 FROM json_tree(NEW.spans) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_navigation_target_no_body_insert BEFORE INSERT ON evidence_snapshots WHEN EXISTS (SELECT 1 FROM json_tree(NEW.navigation_target) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_navigation_target_no_body_update BEFORE UPDATE ON evidence_snapshots WHEN EXISTS (SELECT 1 FROM json_tree(NEW.navigation_target) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER evidence_bundles_stable_id BEFORE UPDATE ON evidence_bundles WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER evidence_bundle_members_stable_id BEFORE UPDATE ON evidence_bundle_members WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER citation_entries_stable_id BEFORE UPDATE ON citation_entries WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER citation_send_members_stable_id BEFORE UPDATE ON citation_send_members WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER answer_evidence_links_stable_id BEFORE UPDATE ON answer_evidence_links WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER answer_feedback_stable_id BEFORE UPDATE ON answer_feedback WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER artifact_dependencies_stable_id BEFORE UPDATE ON artifact_dependencies WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER safe_audit_payloads_stable_id BEFORE UPDATE ON safe_audit_payloads WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER eval_datasets_stable_id BEFORE UPDATE ON eval_datasets WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER eval_dataset_versions_stable_id BEFORE UPDATE ON eval_dataset_versions WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER eval_cases_stable_id BEFORE UPDATE ON eval_cases WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_stable_id BEFORE UPDATE ON eval_evidence_atoms WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_native_spans_no_body_insert BEFORE INSERT ON eval_evidence_atoms WHEN EXISTS (SELECT 1 FROM json_tree(NEW.native_spans) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER eval_evidence_atoms_native_spans_no_body_update BEFORE UPDATE ON eval_evidence_atoms WHEN EXISTS (SELECT 1 FROM json_tree(NEW.native_spans) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER eval_plans_stable_id BEFORE UPDATE ON eval_plans WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER eval_expected_matrix_stable_id BEFORE UPDATE ON eval_expected_matrix WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER eval_expected_matrix_source_bindings_no_body_insert BEFORE INSERT ON eval_expected_matrix WHEN EXISTS (SELECT 1 FROM json_tree(NEW.source_bindings) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER eval_expected_matrix_source_bindings_no_body_update BEFORE UPDATE ON eval_expected_matrix WHEN EXISTS (SELECT 1 FROM json_tree(NEW.source_bindings) WHERE key IN ('text','body','quote','prefix','suffix','description','content','fact','condition','expected','headers','acceptedExpressions','note')) BEGIN SELECT RAISE(ABORT,'INLINE_BODY_FORBIDDEN'); END;

--> statement-breakpoint
CREATE TRIGGER eval_runs_stable_id BEFORE UPDATE ON eval_runs WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER eval_execution_attempts_stable_id BEFORE UPDATE ON eval_execution_attempts WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER eval_scoring_attempts_stable_id BEFORE UPDATE ON eval_scoring_attempts WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER eval_case_results_stable_id BEFORE UPDATE ON eval_case_results WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER eval_metric_results_stable_id BEFORE UPDATE ON eval_metric_results WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER quality_gate_policies_stable_id BEFORE UPDATE ON quality_gate_policies WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER quality_gate_runs_stable_id BEFORE UPDATE ON quality_gate_runs WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER index_publications_stable_id BEFORE UPDATE ON index_publications WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER index_candidate_decisions_stable_id BEFORE UPDATE ON index_candidate_decisions WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER knowledge_lineage_stable_id BEFORE UPDATE ON knowledge_lineage WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER claim_reviews_stable_id BEFORE UPDATE ON claim_reviews WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER conflict_groups_stable_id BEFORE UPDATE ON conflict_groups WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER similarity_groups_stable_id BEFORE UPDATE ON similarity_groups WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER knowledge_gap_candidates_stable_id BEFORE UPDATE ON knowledge_gap_candidates WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER legacy_representation_mappings_stable_id BEFORE UPDATE ON legacy_representation_mappings WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;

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
CREATE TRIGGER dataset_initial_draft BEFORE INSERT ON eval_dataset_versions WHEN NEW.frozen_at IS NOT NULL OR NEW.state!='draft'
BEGIN SELECT RAISE(ABORT,'DATASET_MUST_START_DRAFT'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_initial_build BEFORE INSERT ON index_manifests WHEN NEW.state NOT IN ('building','legacy_staged')
BEGIN SELECT RAISE(ABORT,'MANIFEST_MUST_START_BUILDING'); END;
--> statement-breakpoint
CREATE TRIGGER bundle_members_sealed BEFORE INSERT ON evidence_bundle_members WHEN EXISTS (SELECT 1 FROM citation_entries c WHERE c.bundle_id=NEW.bundle_id)
BEGIN SELECT RAISE(ABORT,'BUNDLE_ALREADY_CITED'); END;
--> statement-breakpoint
CREATE TRIGGER citation_evidence_hash BEFORE INSERT ON citation_entries WHEN NEW.evidence_id IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM evidence_snapshots e WHERE e.id=NEW.evidence_id AND e.content_hash=NEW.content_hash)
BEGIN SELECT RAISE(ABORT,'CITATION_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER citation_bundle_hash BEFORE INSERT ON citation_entries WHEN NEW.bundle_id IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM evidence_bundles b WHERE b.id=NEW.bundle_id AND b.content_hash=NEW.content_hash
AND b.content_hash=rag_sha256(json_object('relations',json(b.relations),'members',json((SELECT json_group_array(evidence_id) FROM (SELECT evidence_id FROM evidence_bundle_members WHERE bundle_id=b.id ORDER BY ordinal))))))
BEGIN SELECT RAISE(ABORT,'CITATION_HASH_MISMATCH'); END;

--> statement-breakpoint
CREATE TRIGGER representation_revisions_safe_reason BEFORE INSERT ON representation_revisions WHEN NEW.reason='' OR NEW.reason GLOB '*[^A-Z0-9_]*' BEGIN SELECT RAISE(ABORT,'REASON_CODE_REQUIRED'); END;

--> statement-breakpoint
CREATE TRIGGER index_publications_safe_reason BEFORE INSERT ON index_publications WHEN NEW.reason='' OR NEW.reason GLOB '*[^A-Z0-9_]*' BEGIN SELECT RAISE(ABORT,'REASON_CODE_REQUIRED'); END;

--> statement-breakpoint
CREATE TRIGGER index_candidate_decisions_safe_reason BEFORE INSERT ON index_candidate_decisions WHEN NEW.reason='' OR NEW.reason GLOB '*[^A-Z0-9_]*' BEGIN SELECT RAISE(ABORT,'REASON_CODE_REQUIRED'); END;
--> statement-breakpoint
CREATE TRIGGER catalog_dropped_terminal BEFORE UPDATE ON vector_index_catalog WHEN OLD.state='dropped' AND NEW.state!='dropped'
BEGIN SELECT RAISE(ABORT,'VECTOR_INDEX_DROPPED'); END;
--> statement-breakpoint
CREATE TRIGGER epoch_drift_terminal BEFORE UPDATE ON embedding_compatibility_epochs WHEN OLD.state='drifted' AND NEW.state!='drifted'
BEGIN SELECT RAISE(ABORT,'NEW_COMPATIBILITY_EPOCH_REQUIRED'); END;
