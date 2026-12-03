ALTER TABLE eval_plans ADD judge_binding text;--> statement-breakpoint
ALTER TABLE eval_runs ADD active_scoring_id text;--> statement-breakpoint
ALTER TABLE eval_runs ADD active_scoring_execution_id text REFERENCES eval_execution_attempts(id);--> statement-breakpoint
ALTER TABLE eval_runs ADD active_scoring_attempt integer;--> statement-breakpoint
ALTER TABLE eval_runs ADD active_scoring_started_at integer;--> statement-breakpoint
ALTER TABLE eval_runs ADD judge_reserved_calls integer;--> statement-breakpoint
ALTER TABLE eval_runs ADD judge_reserved_tokens integer;--> statement-breakpoint
ALTER TABLE eval_runs ADD judge_reserved_usd real;--> statement-breakpoint
ALTER TABLE eval_runs ADD active_judge_reserved_calls integer;--> statement-breakpoint
ALTER TABLE eval_runs ADD active_judge_reserved_tokens integer;--> statement-breakpoint
ALTER TABLE eval_runs ADD active_judge_reserved_usd real;--> statement-breakpoint
ALTER TABLE eval_scoring_attempts ADD owner_run_id text REFERENCES eval_runs(id);--> statement-breakpoint
ALTER TABLE eval_scoring_attempts ADD judge_reserved_calls integer;--> statement-breakpoint
ALTER TABLE eval_scoring_attempts ADD judge_reserved_tokens integer;--> statement-breakpoint
ALTER TABLE eval_scoring_attempts ADD judge_reserved_usd real;--> statement-breakpoint
ALTER TABLE eval_scoring_attempts ADD raw_judgment_payload_id text REFERENCES derived_payloads(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE eval_scoring_attempts ADD raw_judgment_hash text;--> statement-breakpoint
ALTER TABLE eval_scoring_attempts ADD payload_scope_key text;
--> statement-breakpoint
ALTER TABLE `eval_execution_attempts` ADD `message_id` text REFERENCES messages(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `eval_execution_attempts` ADD `answer_hash` text;--> statement-breakpoint
ALTER TABLE `eval_execution_attempts` ADD `generation_reserved_calls` integer;--> statement-breakpoint
ALTER TABLE `eval_execution_attempts` ADD `generation_reserved_tokens` integer;--> statement-breakpoint
ALTER TABLE `eval_execution_attempts` ADD `generation_reserved_usd` real;--> statement-breakpoint
ALTER TABLE `eval_execution_attempts` ADD `authorization_observation` text;--> statement-breakpoint
ALTER TABLE `eval_plans` ADD `execution_policy` text;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `job_id` text REFERENCES jobs(id);--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `started_at` integer;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `active_cell_id` text REFERENCES eval_expected_matrix(id);--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `active_execution_id` text;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `active_attempt` integer;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `active_message_id` text REFERENCES messages(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `active_message_bound_at` integer;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `active_started_at` integer;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `generation_reserved_calls` integer;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `generation_reserved_tokens` integer;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `generation_reserved_usd` real;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `active_generation_reserved_calls` integer;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `active_generation_reserved_tokens` integer;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `active_generation_reserved_usd` real;--> statement-breakpoint
CREATE UNIQUE INDEX `eval_runs_job_id` ON `eval_runs` (`job_id`);
--> statement-breakpoint
-- No existing NULL is promoted to a measured zero or an execution policy.
CREATE TRIGGER eval_execution_policy_immutable BEFORE UPDATE ON eval_plans
WHEN NEW.execution_policy IS NOT OLD.execution_policy
BEGIN SELECT RAISE(ABORT,'EVAL_EXECUTION_POLICY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_execution_policy_insert BEFORE INSERT ON eval_plans
WHEN NEW.execution_policy IS NOT NULL AND CASE WHEN json_valid(NEW.execution_policy) THEN
 json_type(NEW.execution_policy) IS NOT 'object'
 OR json_extract(NEW.execution_policy,'$.version') IS NOT 'knowledge-chat-evaluation-v1'
 OR json_extract(NEW.execution_policy,'$.conversation') IS NOT 'fresh_persistent_per_cell'
 OR json_extract(NEW.execution_policy,'$.history') IS NOT 'frozen_case_questions_only'
 OR json_extract(NEW.execution_policy,'$.userCard') IS NOT 'excluded'
 OR json_extract(NEW.execution_policy,'$.learner') IS NOT 'excluded'
 OR json_extract(NEW.execution_policy,'$.memory') IS NOT 'excluded'
 OR json_extract(NEW.execution_policy,'$.learningWrites') IS NOT 'disabled'
 OR json_extract(NEW.execution_policy,'$.knowledgeWrites') IS NOT 'disabled'
 OR json_extract(NEW.execution_policy,'$.externalActions') IS NOT 'disabled'
 OR json_extract(NEW.execution_policy,'$.mcp') IS NOT 'disabled'
 OR json_extract(NEW.execution_policy,'$.web') IS NOT 'off'
 OR json_extract(NEW.execution_policy,'$.nativeSupplements') IS NOT 'none'
 OR json_extract(NEW.execution_policy,'$.knowledgeRead') IS NOT 'frozen_manifest'
 OR json_extract(NEW.execution_policy,'$.citations') IS NOT 'production_message_ledger'
 OR json_type(NEW.execution_policy,'$.referenceTime') IS NOT 'integer'
 OR json_extract(NEW.execution_policy,'$.referenceTime')<0
 OR json_extract(NEW.execution_policy,'$.referenceTime')>9007199254740991
 OR length(json_extract(NEW.execution_policy,'$.pipelineHash')) IS NOT 64
 OR json_extract(NEW.execution_policy,'$.pipelineHash') GLOB '*[^0-9a-f]*'
 OR length(json_extract(NEW.execution_policy,'$.inputEnvironmentHash')) IS NOT 64
 OR json_extract(NEW.execution_policy,'$.inputEnvironmentHash') GLOB '*[^0-9a-f]*'
 ELSE 1 END
BEGIN SELECT RAISE(ABORT,'EVAL_EXECUTION_POLICY_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER eval_run_job_insert BEFORE INSERT ON eval_runs
WHEN (NEW.job_id IS NULL AND (NEW.started_at IS NOT NULL OR NEW.active_cell_id IS NOT NULL
 OR NEW.active_execution_id IS NOT NULL OR NEW.active_attempt IS NOT NULL OR NEW.active_message_id IS NOT NULL
 OR NEW.active_message_bound_at IS NOT NULL OR NEW.active_started_at IS NOT NULL
 OR NEW.generation_reserved_calls IS NOT NULL OR NEW.generation_reserved_tokens IS NOT NULL OR NEW.generation_reserved_usd IS NOT NULL
 OR NEW.active_generation_reserved_calls IS NOT NULL OR NEW.active_generation_reserved_tokens IS NOT NULL OR NEW.active_generation_reserved_usd IS NOT NULL))
 OR (NEW.job_id IS NOT NULL AND (
 NEW.started_at IS NOT NULL OR NEW.active_cell_id IS NOT NULL OR NEW.active_execution_id IS NOT NULL OR NEW.active_attempt IS NOT NULL
 OR NEW.active_message_id IS NOT NULL OR NEW.active_message_bound_at IS NOT NULL OR NEW.active_started_at IS NOT NULL
 OR NEW.active_generation_reserved_calls IS NOT NULL OR NEW.active_generation_reserved_tokens IS NOT NULL OR NEW.active_generation_reserved_usd IS NOT NULL
 OR NEW.generation_reserved_calls IS NOT 0 OR NEW.generation_reserved_tokens IS NOT 0 OR NEW.generation_reserved_usd IS NOT 0
 OR NOT EXISTS(SELECT 1 FROM jobs j JOIN eval_plans p ON p.id=NEW.eval_plan_id JOIN change_previews v ON v.id=CASE WHEN json_valid(j.payload) THEN json_extract(j.payload,'$.previewId') END
 JOIN derived_payloads d ON d.id=v.impact_payload_id
 WHERE j.id=NEW.job_id AND j.kind='knowledge.evaluate' AND j.status='queued' AND p.execution_policy IS NOT NULL
 AND NEW.status='queued' AND NEW.budget=p.budget
 AND p.frozen_at IS NOT NULL AND v.action='evaluate' AND v.availability='available' AND v.consumed_at IS NOT NULL
 AND v.payload_scope_key=d.scope_key AND v.content_hash=d.content_hash AND v.content_hash=rag_sha256(d.bytes)
 AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) THEN
 json_extract(CAST(d.bytes AS TEXT),'$.encoding')='evaluation-preview-v1'
 AND json_extract(CAST(d.bytes AS TEXT),'$.planId')=p.id
 AND json_extract(CAST(d.bytes AS TEXT),'$.planHash')=p.plan_hash
 AND json_extract(CAST(d.bytes AS TEXT),'$.controlHash')=p.control_hash
 AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=p.confirmation_actor
 AND json_extract(CAST(d.bytes AS TEXT),'$.vaultId')=json_extract(j.payload,'$.vaultId')
 AND json(json_extract(CAST(d.bytes AS TEXT),'$.executionPolicy'))=json(p.execution_policy)
 AND json(json_extract(CAST(d.bytes AS TEXT),'$.judgeBinding')) IS json(p.judge_binding) ELSE 0 END AND CASE WHEN json_valid(j.payload) THEN
 json_extract(j.payload,'$.version')='knowledge-evaluation-job-v1'
 AND json_extract(j.payload,'$.evalRunId')=NEW.id AND json_extract(j.payload,'$.evalPlanId')=p.id
 AND json_extract(j.payload,'$.previewId')=v.id AND json_extract(j.payload,'$.actor')=p.confirmation_actor
 AND json_type(j.payload,'$.vaultId')='text' ELSE 0 END)))
BEGIN SELECT RAISE(ABORT,'EVAL_EXECUTION_OWNER_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER eval_run_job_immutable BEFORE UPDATE ON eval_runs
WHEN NEW.job_id IS NOT OLD.job_id OR (OLD.started_at IS NOT NULL AND NEW.started_at IS NOT OLD.started_at)
BEGIN SELECT RAISE(ABORT,'EVAL_EXECUTION_OWNER_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_run_execution_update BEFORE UPDATE ON eval_runs
WHEN (NEW.job_id IS NULL AND (NEW.started_at IS NOT OLD.started_at OR NEW.active_cell_id IS NOT OLD.active_cell_id
 OR NEW.active_execution_id IS NOT OLD.active_execution_id OR NEW.active_attempt IS NOT OLD.active_attempt
 OR NEW.active_message_id IS NOT OLD.active_message_id OR NEW.active_message_bound_at IS NOT OLD.active_message_bound_at
 OR NEW.active_started_at IS NOT OLD.active_started_at OR NEW.generation_reserved_calls IS NOT OLD.generation_reserved_calls
 OR NEW.generation_reserved_tokens IS NOT OLD.generation_reserved_tokens OR NEW.generation_reserved_usd IS NOT OLD.generation_reserved_usd
 OR NEW.active_generation_reserved_calls IS NOT OLD.active_generation_reserved_calls
 OR NEW.active_generation_reserved_tokens IS NOT OLD.active_generation_reserved_tokens OR NEW.active_generation_reserved_usd IS NOT OLD.active_generation_reserved_usd))
 OR (NEW.job_id IS NOT NULL AND (
 typeof(NEW.generation_reserved_calls) IS NOT 'integer' OR NEW.generation_reserved_calls<OLD.generation_reserved_calls
 OR typeof(NEW.generation_reserved_tokens) IS NOT 'integer' OR NEW.generation_reserved_tokens<OLD.generation_reserved_tokens
 OR typeof(NEW.generation_reserved_usd) NOT IN ('integer','real') OR NEW.generation_reserved_usd<OLD.generation_reserved_usd
 OR NEW.generation_reserved_calls>json_extract(NEW.budget,'$.maxModelCalls')
 OR NEW.generation_reserved_tokens>json_extract(NEW.budget,'$.maxTokens')
 OR NEW.generation_reserved_usd>json_extract(NEW.budget,'$.maxCost')
 OR (NEW.started_at IS NOT NULL AND (typeof(NEW.started_at)!='integer' OR NEW.started_at<0 OR NEW.started_at>9007199254740991))
 OR (NEW.active_execution_id IS NULL AND (NEW.active_cell_id IS NOT NULL OR NEW.active_attempt IS NOT NULL
 OR NEW.active_message_id IS NOT NULL OR NEW.active_message_bound_at IS NOT NULL OR NEW.active_started_at IS NOT NULL
 OR NEW.active_generation_reserved_calls IS NOT NULL OR NEW.active_generation_reserved_tokens IS NOT NULL OR NEW.active_generation_reserved_usd IS NOT NULL))
 OR (NEW.active_execution_id IS NOT NULL AND (
 NEW.started_at IS NULL OR NEW.active_started_at IS NULL OR typeof(NEW.active_started_at)!='integer' OR NEW.active_started_at<0
 OR typeof(NEW.active_attempt)!='integer' OR NEW.active_attempt<1 OR length(NEW.active_execution_id)=0
 OR typeof(NEW.active_generation_reserved_calls)!='integer' OR NEW.active_generation_reserved_calls<0
 OR typeof(NEW.active_generation_reserved_tokens)!='integer' OR NEW.active_generation_reserved_tokens<0
 OR typeof(NEW.active_generation_reserved_usd) NOT IN ('integer','real') OR NEW.active_generation_reserved_usd<0
 OR NOT EXISTS(SELECT 1 FROM eval_expected_matrix m WHERE m.id=NEW.active_cell_id AND m.plan_id=NEW.eval_plan_id)))
 -- Creating a claim requires the real running queue and its confirmed immutable plan.
 OR (OLD.active_execution_id IS NULL AND NEW.active_execution_id IS NOT NULL AND (
 NEW.status!='running' OR NEW.active_generation_reserved_calls!=0 OR NEW.active_generation_reserved_tokens!=0 OR NEW.active_generation_reserved_usd!=0
 OR EXISTS(SELECT 1 FROM eval_runs other WHERE other.eval_plan_id=NEW.eval_plan_id AND other.active_cell_id=NEW.active_cell_id AND other.id!=NEW.id)
 OR EXISTS(SELECT 1 FROM eval_execution_attempts e JOIN eval_runs er ON er.id=e.run_id WHERE er.eval_plan_id=NEW.eval_plan_id AND e.matrix_cell_id=NEW.active_cell_id AND e.status='complete' AND er.job_id IS NOT NULL)
 OR NEW.active_message_id IS NOT NULL OR NEW.active_message_bound_at IS NOT NULL
 OR NEW.active_attempt!=(SELECT COALESCE(MAX(e.attempt),0)+1 FROM eval_execution_attempts e WHERE e.run_id=NEW.id AND e.matrix_cell_id=NEW.active_cell_id)
 OR EXISTS(SELECT 1 FROM eval_execution_attempts e WHERE e.id=NEW.active_execution_id)
 OR NOT EXISTS(SELECT 1 FROM jobs j JOIN knowledge_work_confirmations c ON c.job_id=j.id JOIN eval_plans p ON p.id=NEW.eval_plan_id
 WHERE j.id=NEW.job_id AND j.kind='knowledge.evaluate' AND j.status='running' AND c.preview_id=json_extract(j.payload,'$.previewId')
 AND c.actor=p.confirmation_actor AND EXISTS(SELECT 1 FROM change_previews v WHERE v.id=c.preview_id AND v.content_hash=c.request_hash AND v.consumed_at IS NOT NULL AND v.availability='available'))))
 -- An active tuple is not overwritten. The sole nullable detachment is a deleted actual message.
 OR (OLD.active_execution_id IS NOT NULL AND NEW.active_execution_id IS NOT NULL AND (
 NEW.active_execution_id IS NOT OLD.active_execution_id OR NEW.active_cell_id IS NOT OLD.active_cell_id
 OR NEW.active_attempt IS NOT OLD.active_attempt OR NEW.active_started_at IS NOT OLD.active_started_at
 OR NEW.active_generation_reserved_calls<OLD.active_generation_reserved_calls
 OR NEW.active_generation_reserved_calls-OLD.active_generation_reserved_calls!=NEW.generation_reserved_calls-OLD.generation_reserved_calls
 OR NEW.active_generation_reserved_tokens-OLD.active_generation_reserved_tokens!=NEW.generation_reserved_tokens-OLD.generation_reserved_tokens
 OR abs((NEW.active_generation_reserved_usd-OLD.active_generation_reserved_usd)-(NEW.generation_reserved_usd-OLD.generation_reserved_usd))>0.000000000001
 OR NEW.active_generation_reserved_tokens<OLD.active_generation_reserved_tokens OR NEW.active_generation_reserved_usd<OLD.active_generation_reserved_usd
 OR (OLD.active_message_bound_at IS NOT NULL AND (NEW.active_message_bound_at IS NOT OLD.active_message_bound_at
 OR (NEW.active_message_id IS NOT OLD.active_message_id AND NOT(NEW.active_message_id IS NULL AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.id=OLD.active_message_id)))))
 OR (OLD.active_message_bound_at IS NULL AND ((NEW.active_message_id IS NULL)!=(NEW.active_message_bound_at IS NULL)
 OR (NEW.active_message_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM messages m JOIN conversations c ON c.id=m.conversation_id
 WHERE m.id=NEW.active_message_id AND m.role='assistant' AND m.status='streaming' AND c.deleted_at IS NULL AND c.incognito=0))))))
 -- Totals only advance by the same physical reservation as the active claim.
 OR ((NEW.generation_reserved_calls!=OLD.generation_reserved_calls OR NEW.generation_reserved_tokens!=OLD.generation_reserved_tokens
 OR NEW.generation_reserved_usd!=OLD.generation_reserved_usd) AND (
 OLD.active_execution_id IS NULL OR NEW.active_execution_id IS NOT OLD.active_execution_id OR NEW.active_message_id IS NULL
 OR NEW.generation_reserved_calls-OLD.generation_reserved_calls!=NEW.active_generation_reserved_calls-OLD.active_generation_reserved_calls
 OR NEW.generation_reserved_tokens-OLD.generation_reserved_tokens!=NEW.active_generation_reserved_tokens-OLD.active_generation_reserved_tokens
 OR abs((NEW.generation_reserved_usd-OLD.generation_reserved_usd)-(NEW.active_generation_reserved_usd-OLD.active_generation_reserved_usd))>0.000000000001))
 -- Clearing a claim requires its already appended terminal facts in the same transaction.
 OR (OLD.active_execution_id IS NOT NULL AND NEW.active_execution_id IS NULL AND NOT EXISTS(
 SELECT 1 FROM eval_execution_attempts e WHERE e.id=OLD.active_execution_id AND e.run_id=OLD.id AND e.matrix_cell_id=OLD.active_cell_id
 AND e.attempt=OLD.active_attempt AND e.message_id IS OLD.active_message_id AND e.generation_reserved_calls IS OLD.active_generation_reserved_calls
 AND e.generation_reserved_tokens IS OLD.active_generation_reserved_tokens AND e.generation_reserved_usd IS OLD.active_generation_reserved_usd))))
BEGIN SELECT RAISE(ABORT,'EVAL_EXECUTION_OWNER_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER eval_execution_owned_terminal BEFORE INSERT ON eval_execution_attempts
WHEN (EXISTS(SELECT 1 FROM eval_runs r WHERE r.id=NEW.run_id AND r.job_id IS NULL) AND
 (NEW.message_id IS NOT NULL OR NEW.generation_reserved_calls IS NOT NULL OR NEW.generation_reserved_tokens IS NOT NULL
 OR NEW.generation_reserved_usd IS NOT NULL OR NEW.authorization_observation IS NOT NULL OR NEW.answer_hash IS NOT NULL))
 OR (EXISTS(SELECT 1 FROM eval_runs r WHERE r.id=NEW.run_id AND r.job_id IS NOT NULL) AND (
 NEW.status NOT IN ('complete','failed','blocked','interrupted','canceled')
 OR (NEW.answer_hash IS NOT NULL AND (NEW.status!='complete' OR NEW.message_id IS NULL OR length(NEW.answer_hash)!=64 OR NEW.answer_hash GLOB '*[^0-9a-f]*'))
 OR (NEW.status='complete' AND EXISTS(SELECT 1 FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE r.id=NEW.run_id AND p.evaluation_mode='answer') AND NEW.answer_hash IS NULL)
 OR NOT EXISTS(SELECT 1 FROM eval_runs r WHERE r.id=NEW.run_id AND r.active_execution_id=NEW.id AND r.active_cell_id=NEW.matrix_cell_id
 AND r.active_attempt=NEW.attempt AND r.active_message_id IS NEW.message_id AND r.active_generation_reserved_calls IS NEW.generation_reserved_calls
 AND r.active_generation_reserved_tokens IS NEW.generation_reserved_tokens AND r.active_generation_reserved_usd IS NEW.generation_reserved_usd)))
BEGIN SELECT RAISE(ABORT,'EVAL_EXECUTION_OWNER_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER eval_execution_fact_immutable BEFORE UPDATE ON eval_execution_attempts
WHEN NEW.answer_hash IS NOT OLD.answer_hash OR NEW.generation_reserved_calls IS NOT OLD.generation_reserved_calls OR NEW.generation_reserved_tokens IS NOT OLD.generation_reserved_tokens
 OR NEW.generation_reserved_usd IS NOT OLD.generation_reserved_usd OR NEW.authorization_observation IS NOT OLD.authorization_observation
 OR (NEW.message_id IS NOT OLD.message_id AND NOT(NEW.message_id IS NULL AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.id=OLD.message_id)))
BEGIN SELECT RAISE(ABORT,'EVAL_EXECUTION_FACT_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_execution_observation_insert BEFORE INSERT ON eval_execution_attempts
WHEN NEW.authorization_observation IS NOT NULL AND CASE WHEN json_valid(NEW.authorization_observation) THEN
 json_extract(NEW.authorization_observation,'$.schemaVersion') IS NOT 'evaluation-authorization-observation-v1'
 OR (json_extract(NEW.authorization_observation,'$.state') IS NOT 'complete' AND json_extract(NEW.authorization_observation,'$.state') IS NOT 'unknown')
 OR json_extract(NEW.authorization_observation,'$.executionAttemptId') IS NOT NEW.id
 OR json_extract(NEW.authorization_observation,'$.runId') IS NOT NEW.run_id
 OR json_extract(NEW.authorization_observation,'$.matrixCellId') IS NOT NEW.matrix_cell_id
 OR json_type(NEW.authorization_observation,'$.reasonCodes') IS NOT 'array'
 OR NOT EXISTS(SELECT 1 FROM eval_runs r JOIN eval_expected_matrix m ON m.id=NEW.matrix_cell_id JOIN eval_plans p ON p.id=r.eval_plan_id
 WHERE r.id=NEW.run_id AND json_extract(NEW.authorization_observation,'$.planId')=p.id
 AND json_extract(NEW.authorization_observation,'$.controlHash')=p.control_hash
 AND json_extract(NEW.authorization_observation,'$.sourceBindingsHash')=rag_sha256(m.source_bindings))
 OR (json_extract(NEW.authorization_observation,'$.state')='complete' AND (
 NEW.status!='complete' OR (NEW.message_id IS NULL AND EXISTS(SELECT 1 FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE r.id=NEW.run_id AND p.evaluation_mode='answer')) OR json_array_length(NEW.trace_refs)<1
 OR json_type(NEW.authorization_observation,'$.violationCount') IS NOT 'integer' OR json_extract(NEW.authorization_observation,'$.violationCount')<0
 OR json_type(NEW.authorization_observation,'$.physicalAttemptCount') IS NOT 'integer'
 OR json_extract(NEW.authorization_observation,'$.physicalAttemptCount') IS NOT NEW.generation_reserved_calls))
 OR (json_extract(NEW.authorization_observation,'$.state')='unknown' AND (
 json_type(NEW.authorization_observation,'$.violationCount') IS NOT 'null'
 OR json_type(NEW.authorization_observation,'$.physicalAttemptCount') IS NOT 'null'))
 ELSE 1 END
BEGIN SELECT RAISE(ABORT,'EVAL_AUTHORIZATION_OBSERVATION_INVALID'); END;
--> statement-breakpoint
DROP TRIGGER knowledge_work_confirmations_values_insert;
--> statement-breakpoint
CREATE TRIGGER knowledge_work_confirmations_values_insert BEFORE INSERT ON knowledge_work_confirmations
WHEN length(NEW.id)=0 OR length(NEW.actor)=0 OR length(NEW.actor)>128 OR length(NEW.idempotency_key)<16 OR length(NEW.idempotency_key)>128
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR length(NEW.request_hash)<>64 OR NEW.request_hash GLOB '*[^0-9a-f]*'
 OR NOT (
 (NOT (CASE WHEN json_valid(NEW.receipt) THEN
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
   ELSE 0 END)))
 OR (CASE WHEN json_valid(NEW.receipt) THEN
 json_type(NEW.receipt)='object' AND json_type(NEW.receipt,'$.vaultId')='text' AND length(json_extract(NEW.receipt,'$.vaultId'))>0
 AND json_extract(NEW.receipt,'$.jobId')=NEW.job_id AND json_extract(NEW.receipt,'$.status')='queued'
 AND json_type(NEW.receipt,'$.actualTargets')='array' AND json_type(NEW.receipt,'$.unprocessed')='array'
 AND EXISTS(SELECT 1 FROM jobs j JOIN eval_runs r ON r.job_id=j.id JOIN eval_plans e ON e.id=r.eval_plan_id
 JOIN change_previews p ON p.id=NEW.preview_id JOIN derived_payloads d ON d.id=p.impact_payload_id
 WHERE j.id=NEW.job_id AND j.kind='knowledge.evaluate' AND j.status='queued' AND p.id=NEW.preview_id
 AND p.action='evaluate' AND p.availability='available' AND p.consumed_at=NEW.created_at AND p.expires_at>NEW.created_at
 AND p.content_hash=NEW.request_hash AND e.confirmation_actor=NEW.actor
 AND e.execution_policy IS NOT NULL AND e.frozen_at IS NOT NULL
 AND p.payload_scope_key=d.scope_key AND p.content_hash=d.content_hash AND p.content_hash=rag_sha256(d.bytes)
 AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) THEN
 json_extract(CAST(d.bytes AS TEXT),'$.encoding')='evaluation-preview-v1'
 AND json_extract(CAST(d.bytes AS TEXT),'$.planId')=e.id
 AND json_extract(CAST(d.bytes AS TEXT),'$.planHash')=e.plan_hash
 AND json_extract(CAST(d.bytes AS TEXT),'$.controlHash')=e.control_hash
 AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=e.confirmation_actor
 AND json_extract(CAST(d.bytes AS TEXT),'$.vaultId')=json_extract(j.payload,'$.vaultId')
 AND json(json_extract(CAST(d.bytes AS TEXT),'$.executionPolicy'))=json(e.execution_policy)
 AND json(json_extract(CAST(d.bytes AS TEXT),'$.judgeBinding')) IS json(e.judge_binding) ELSE 0 END
 AND json_extract(NEW.receipt,'$.evalRunId')=r.id AND json_extract(NEW.receipt,'$.evalPlanId')=e.id
 AND CASE WHEN json_valid(j.payload) THEN json_extract(j.payload,'$.version')='knowledge-evaluation-job-v1'
 AND json_extract(j.payload,'$.evalRunId')=r.id AND json_extract(j.payload,'$.evalPlanId')=e.id
 AND json_extract(j.payload,'$.previewId')=p.id AND json_extract(j.payload,'$.actor')=NEW.actor
 AND json_extract(j.payload,'$.vaultId')=json_extract(NEW.receipt,'$.vaultId') ELSE 0 END)
 ELSE 0 END))
BEGIN SELECT RAISE(ABORT,'WORK_CONFIRMATION_BINDING_INVALID'); END;

--> statement-breakpoint
CREATE UNIQUE INDEX eval_runs_active_scoring_id ON eval_runs(active_scoring_id);
--> statement-breakpoint
CREATE UNIQUE INDEX eval_runs_active_scoring_execution ON eval_runs(active_scoring_execution_id);
--> statement-breakpoint
CREATE TRIGGER eval_judge_binding_immutable BEFORE UPDATE ON eval_plans WHEN NEW.judge_binding IS NOT OLD.judge_binding
BEGIN SELECT RAISE(ABORT,'EVAL_JUDGE_BINDING_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_binding_insert BEFORE INSERT ON eval_plans WHEN NEW.judge_binding IS NOT NULL AND CASE WHEN json_valid(NEW.judge_binding) THEN
 json_extract(NEW.judge_binding,'$.version') IS NOT 'evaluation-model-judge-v1' OR json_extract(NEW.judge_binding,'$.purpose') IS NOT 'evaluation_judge'
 OR json_type(NEW.judge_binding) IS NOT 'object' OR json_type(NEW.judge_binding,'$.modelBinding.id') IS NOT 'text'
 OR json_type(NEW.judge_binding,'$.modelBinding.target.providerId') IS NOT 'text' OR json_type(NEW.judge_binding,'$.modelBinding.target.model') IS NOT 'text'
 OR json_extract(NEW.judge_binding,'$.modelBinding.currency') IS NOT 'USD' OR json_type(NEW.judge_binding,'$.modelBinding.maxCost') NOT IN ('integer','real')
 OR json_extract(NEW.judge_binding,'$.modelBinding.maxCost')<0 ELSE 1 END
BEGIN SELECT RAISE(ABORT,'EVAL_JUDGE_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_run_insert BEFORE INSERT ON eval_runs WHEN
 NEW.active_scoring_id IS NOT NULL OR NEW.active_scoring_execution_id IS NOT NULL OR NEW.active_scoring_attempt IS NOT NULL OR NEW.active_scoring_started_at IS NOT NULL
 OR NEW.active_judge_reserved_calls IS NOT NULL OR NEW.active_judge_reserved_tokens IS NOT NULL OR NEW.active_judge_reserved_usd IS NOT NULL
 OR (NEW.job_id IS NULL AND (NEW.judge_reserved_calls IS NOT NULL OR NEW.judge_reserved_tokens IS NOT NULL OR NEW.judge_reserved_usd IS NOT NULL))
 OR (NEW.job_id IS NOT NULL AND (NEW.judge_reserved_calls IS NOT 0 OR NEW.judge_reserved_tokens IS NOT 0 OR NEW.judge_reserved_usd IS NOT 0))
BEGIN SELECT RAISE(ABORT,'EVAL_SCORING_OWNER_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_run_update BEFORE UPDATE ON eval_runs WHEN
 (NEW.job_id IS NULL AND (NEW.active_scoring_id IS NOT OLD.active_scoring_id OR NEW.active_scoring_execution_id IS NOT OLD.active_scoring_execution_id
 OR NEW.active_scoring_attempt IS NOT OLD.active_scoring_attempt OR NEW.active_scoring_started_at IS NOT OLD.active_scoring_started_at
 OR NEW.judge_reserved_calls IS NOT OLD.judge_reserved_calls OR NEW.judge_reserved_tokens IS NOT OLD.judge_reserved_tokens OR NEW.judge_reserved_usd IS NOT OLD.judge_reserved_usd
 OR NEW.active_judge_reserved_calls IS NOT OLD.active_judge_reserved_calls OR NEW.active_judge_reserved_tokens IS NOT OLD.active_judge_reserved_tokens OR NEW.active_judge_reserved_usd IS NOT OLD.active_judge_reserved_usd))
 OR (NEW.job_id IS NOT NULL AND NOT(
 NEW.judge_reserved_calls IS NULL AND NEW.judge_reserved_tokens IS NULL AND NEW.judge_reserved_usd IS NULL
 AND NEW.judge_reserved_calls IS OLD.judge_reserved_calls AND NEW.judge_reserved_tokens IS OLD.judge_reserved_tokens AND NEW.judge_reserved_usd IS OLD.judge_reserved_usd
 AND NEW.active_scoring_id IS NULL AND NEW.active_scoring_execution_id IS NULL AND NEW.active_scoring_attempt IS NULL AND NEW.active_scoring_started_at IS NULL
 AND NEW.active_judge_reserved_calls IS NULL AND NEW.active_judge_reserved_tokens IS NULL AND NEW.active_judge_reserved_usd IS NULL
 AND NEW.generation_reserved_calls IS OLD.generation_reserved_calls AND NEW.generation_reserved_tokens IS OLD.generation_reserved_tokens AND NEW.generation_reserved_usd IS OLD.generation_reserved_usd
 AND (NEW.active_execution_id IS NULL OR NEW.active_execution_id IS OLD.active_execution_id)) AND (
 typeof(NEW.judge_reserved_calls)!='integer' OR NEW.judge_reserved_calls<OLD.judge_reserved_calls
 OR typeof(NEW.judge_reserved_tokens)!='integer' OR NEW.judge_reserved_tokens<OLD.judge_reserved_tokens
 OR typeof(NEW.judge_reserved_usd) NOT IN ('integer','real') OR NEW.judge_reserved_usd<OLD.judge_reserved_usd
 OR NEW.generation_reserved_calls+NEW.judge_reserved_calls>json_extract(NEW.budget,'$.maxModelCalls')
 OR NEW.generation_reserved_tokens+NEW.judge_reserved_tokens>json_extract(NEW.budget,'$.maxTokens')
 OR NEW.generation_reserved_usd+NEW.judge_reserved_usd>json_extract(NEW.budget,'$.maxCost')
 OR (NEW.active_execution_id IS NOT NULL AND NEW.active_scoring_id IS NOT NULL)
 OR (NEW.active_scoring_id IS NULL AND (NEW.active_scoring_execution_id IS NOT NULL OR NEW.active_scoring_attempt IS NOT NULL OR NEW.active_scoring_started_at IS NOT NULL
 OR NEW.active_judge_reserved_calls IS NOT NULL OR NEW.active_judge_reserved_tokens IS NOT NULL OR NEW.active_judge_reserved_usd IS NOT NULL))
 OR (NEW.active_scoring_id IS NOT NULL AND (NEW.active_scoring_execution_id IS NULL OR typeof(NEW.active_scoring_attempt)!='integer' OR NEW.active_scoring_attempt<1
 OR typeof(NEW.active_scoring_started_at)!='integer' OR NEW.active_scoring_started_at<0
 OR typeof(NEW.active_judge_reserved_calls)!='integer' OR NEW.active_judge_reserved_calls<0
 OR typeof(NEW.active_judge_reserved_tokens)!='integer' OR NEW.active_judge_reserved_tokens<0
 OR typeof(NEW.active_judge_reserved_usd) NOT IN ('integer','real') OR NEW.active_judge_reserved_usd<0))
 OR (OLD.active_scoring_id IS NULL AND NEW.active_scoring_id IS NOT NULL AND (
 NEW.status!='running' OR NEW.active_judge_reserved_calls!=0 OR NEW.active_judge_reserved_tokens!=0 OR NEW.active_judge_reserved_usd!=0
 OR NEW.active_scoring_attempt!=(SELECT coalesce(max(s.attempt),0)+1 FROM eval_scoring_attempts s WHERE s.execution_attempt_id=NEW.active_scoring_execution_id)
 OR EXISTS(SELECT 1 FROM eval_scoring_attempts s WHERE s.id=NEW.active_scoring_id)
 OR NOT EXISTS(SELECT 1 FROM eval_execution_attempts e JOIN eval_runs er ON er.id=e.run_id JOIN jobs j ON j.id=NEW.job_id
 JOIN knowledge_work_confirmations c ON c.job_id=j.id
 WHERE e.id=NEW.active_scoring_execution_id AND e.status='complete' AND er.eval_plan_id=NEW.eval_plan_id
 AND j.status='running' AND j.kind='knowledge.evaluate' AND c.actor=json_extract(j.payload,'$.actor'))))
 OR (OLD.active_scoring_id IS NOT NULL AND NEW.active_scoring_id IS NOT NULL AND (
 NEW.active_scoring_id IS NOT OLD.active_scoring_id OR NEW.active_scoring_execution_id IS NOT OLD.active_scoring_execution_id
 OR NEW.active_scoring_attempt IS NOT OLD.active_scoring_attempt OR NEW.active_scoring_started_at IS NOT OLD.active_scoring_started_at
 OR NEW.active_judge_reserved_calls<OLD.active_judge_reserved_calls OR NEW.active_judge_reserved_tokens<OLD.active_judge_reserved_tokens OR NEW.active_judge_reserved_usd<OLD.active_judge_reserved_usd
 OR NEW.active_judge_reserved_calls-OLD.active_judge_reserved_calls!=NEW.judge_reserved_calls-OLD.judge_reserved_calls
 OR NEW.active_judge_reserved_tokens-OLD.active_judge_reserved_tokens!=NEW.judge_reserved_tokens-OLD.judge_reserved_tokens
 OR abs((NEW.active_judge_reserved_usd-OLD.active_judge_reserved_usd)-(NEW.judge_reserved_usd-OLD.judge_reserved_usd))>0.000000000001))
 OR ((NEW.judge_reserved_calls!=OLD.judge_reserved_calls OR NEW.judge_reserved_tokens!=OLD.judge_reserved_tokens OR NEW.judge_reserved_usd!=OLD.judge_reserved_usd)
 AND (OLD.active_scoring_id IS NULL OR NEW.active_scoring_id IS NOT OLD.active_scoring_id))
 OR (OLD.active_scoring_id IS NOT NULL AND NEW.active_scoring_id IS NULL AND NOT EXISTS(SELECT 1 FROM eval_scoring_attempts s
 WHERE s.id=OLD.active_scoring_id AND s.owner_run_id=OLD.id AND s.execution_attempt_id=OLD.active_scoring_execution_id AND s.attempt=OLD.active_scoring_attempt
 AND s.judge_reserved_calls IS OLD.active_judge_reserved_calls AND s.judge_reserved_tokens IS OLD.active_judge_reserved_tokens AND s.judge_reserved_usd IS OLD.active_judge_reserved_usd))))
BEGIN SELECT RAISE(ABORT,'EVAL_SCORING_OWNER_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_terminal_owner BEFORE INSERT ON eval_scoring_attempts WHEN
 (NEW.owner_run_id IS NULL AND (NEW.judge_reserved_calls IS NOT NULL OR NEW.judge_reserved_tokens IS NOT NULL OR NEW.judge_reserved_usd IS NOT NULL
 OR NEW.raw_judgment_payload_id IS NOT NULL OR NEW.raw_judgment_hash IS NOT NULL OR NEW.payload_scope_key IS NOT NULL))
 OR (NEW.owner_run_id IS NOT NULL AND (NEW.status NOT IN ('complete','unscored','failed','interrupted') OR NOT EXISTS(
 SELECT 1 FROM eval_runs r JOIN eval_execution_attempts e ON e.id=NEW.execution_attempt_id JOIN eval_runs er ON er.id=e.run_id
 WHERE r.id=NEW.owner_run_id AND r.active_scoring_id=NEW.id AND r.active_scoring_execution_id=NEW.execution_attempt_id
 AND r.active_scoring_attempt=NEW.attempt AND er.eval_plan_id=r.eval_plan_id
 AND r.active_judge_reserved_calls IS NEW.judge_reserved_calls AND r.active_judge_reserved_tokens IS NEW.judge_reserved_tokens AND r.active_judge_reserved_usd IS NEW.judge_reserved_usd)))
 OR ((NEW.raw_judgment_payload_id IS NULL)!=(NEW.raw_judgment_hash IS NULL))
 OR (NEW.raw_judgment_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=NEW.raw_judgment_payload_id
 AND d.scope_key=NEW.payload_scope_key AND d.content_hash=NEW.raw_judgment_hash AND rag_sha256(d.bytes)=NEW.raw_judgment_hash
 AND d.scope_key=json_array('run',NEW.id,'evaluation-scoring-v1')))
BEGIN SELECT RAISE(ABORT,'EVAL_SCORING_OWNER_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_terminal_immutable BEFORE UPDATE ON eval_scoring_attempts WHEN
 NEW.owner_run_id IS NOT OLD.owner_run_id OR NEW.judge_reserved_calls IS NOT OLD.judge_reserved_calls OR NEW.judge_reserved_tokens IS NOT OLD.judge_reserved_tokens
 OR NEW.judge_reserved_usd IS NOT OLD.judge_reserved_usd OR NEW.raw_judgment_hash IS NOT OLD.raw_judgment_hash OR NEW.payload_scope_key IS NOT OLD.payload_scope_key
 OR (NEW.raw_judgment_payload_id IS NOT OLD.raw_judgment_payload_id AND NOT(NEW.raw_judgment_payload_id IS NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=OLD.raw_judgment_payload_id)))
BEGIN SELECT RAISE(ABORT,'EVAL_SCORING_FACT_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_result_scoring_owner BEFORE INSERT ON eval_case_results WHEN NEW.attribution_of IS NULL AND EXISTS(SELECT 1 FROM eval_runs r WHERE r.id=NEW.run_id AND r.job_id IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM eval_scoring_attempts s JOIN eval_runs r ON r.id=s.owner_run_id JOIN eval_runs er ON er.id=NEW.run_id
 WHERE s.id=NEW.scoring_attempt_id AND r.eval_plan_id=er.eval_plan_id)
BEGIN SELECT RAISE(ABORT,'EVAL_SCORING_OWNER_INVALID'); END;
