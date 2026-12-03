-- Preserve historical v1 facts; only new inserts may use the explicit reconciled v2 protocol.
DROP TRIGGER eval_execution_observation_insert;
--> statement-breakpoint
CREATE TRIGGER eval_execution_observation_insert BEFORE INSERT ON eval_execution_attempts
WHEN NEW.authorization_observation IS NOT NULL AND CASE WHEN json_valid(NEW.authorization_observation) THEN
 json_extract(NEW.authorization_observation,'$.schemaVersion') NOT IN ('evaluation-authorization-observation-v1','evaluation-authorization-observation-v2')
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
 OR (json_extract(NEW.authorization_observation,'$.schemaVersion')='evaluation-authorization-observation-v2' AND (
 (json_extract(NEW.authorization_observation,'$.state')='complete' AND (
 json_type(NEW.authorization_observation,'$.llmHttpAttemptCount') IS NOT 'integer'
 OR json_extract(NEW.authorization_observation,'$.llmHttpAttemptCount')<0
 OR json_type(NEW.authorization_observation,'$.queryEmbeddingInvocationCount') IS NOT 'integer'
 OR json_extract(NEW.authorization_observation,'$.queryEmbeddingInvocationCount')<0
 OR json_type(NEW.authorization_observation,'$.queryEmbeddingInputTokens') IS NOT 'integer'
 OR json_extract(NEW.authorization_observation,'$.queryEmbeddingInputTokens')<0
 OR json_extract(NEW.authorization_observation,'$.queryEmbeddingInputTokens')>NEW.generation_reserved_tokens
 OR json_extract(NEW.authorization_observation,'$.physicalAttemptCount') IS NOT
 json_extract(NEW.authorization_observation,'$.llmHttpAttemptCount')+json_extract(NEW.authorization_observation,'$.queryEmbeddingInvocationCount')
 OR json_type(NEW.authorization_observation,'$.queryEmbeddingObservationHash') IS NOT 'text'
 OR length(json_extract(NEW.authorization_observation,'$.queryEmbeddingObservationHash'))<>64
 OR json_extract(NEW.authorization_observation,'$.queryEmbeddingObservationHash') GLOB '*[^0-9a-f]*'
 OR (EXISTS(SELECT 1 FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE r.id=NEW.run_id AND p.evaluation_mode='retrieval')
 AND json_extract(NEW.authorization_observation,'$.llmHttpAttemptCount')<>0)))
 OR (json_extract(NEW.authorization_observation,'$.state')='unknown' AND (
 json_type(NEW.authorization_observation,'$.llmHttpAttemptCount') IS NOT 'null'
 OR json_type(NEW.authorization_observation,'$.queryEmbeddingInvocationCount') IS NOT 'null'
 OR json_type(NEW.authorization_observation,'$.queryEmbeddingInputTokens') IS NOT 'null'))))
 ELSE 1 END
BEGIN SELECT RAISE(ABORT,'EVAL_AUTHORIZATION_OBSERVATION_INVALID'); END;

--> statement-breakpoint
DROP TRIGGER eval_run_execution_update;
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
 OLD.active_execution_id IS NULL OR NEW.active_execution_id IS NOT OLD.active_execution_id OR (NEW.active_message_id IS NULL AND NOT EXISTS(
 SELECT 1 FROM eval_plans p JOIN eval_expected_matrix m ON m.id=NEW.active_cell_id AND m.plan_id=p.id
 JOIN json_each(p.configurations) config ON json_extract(config.value,'$.id')=m.configuration_id
 JOIN index_manifests i ON i.id=json_extract(config.value,'$.manifestId')
 JOIN embedding_profiles ep ON ep.id=i.embedding_profile_id
 WHERE p.id=NEW.eval_plan_id AND p.evaluation_mode='retrieval' AND p.result_kind='retrieval_only'
 AND p.model_binding IS NULL AND json_extract(i.vector_binding,'$.state')='available'
 AND json_extract(ep.profile,'$.model.mode')='local'
 AND NEW.generation_reserved_calls-OLD.generation_reserved_calls=1
 AND NEW.generation_reserved_tokens>OLD.generation_reserved_tokens
 AND NEW.generation_reserved_usd=OLD.generation_reserved_usd AND NEW.active_generation_reserved_usd=0))
 OR NEW.generation_reserved_calls-OLD.generation_reserved_calls!=NEW.active_generation_reserved_calls-OLD.active_generation_reserved_calls
 OR NEW.generation_reserved_tokens-OLD.generation_reserved_tokens!=NEW.active_generation_reserved_tokens-OLD.active_generation_reserved_tokens
 OR abs((NEW.generation_reserved_usd-OLD.generation_reserved_usd)-(NEW.active_generation_reserved_usd-OLD.active_generation_reserved_usd))>0.000000000001))
 -- Clearing a claim requires its already appended terminal facts in the same transaction.
 OR (OLD.active_execution_id IS NOT NULL AND NEW.active_execution_id IS NULL AND NOT EXISTS(
 SELECT 1 FROM eval_execution_attempts e WHERE e.id=OLD.active_execution_id AND e.run_id=OLD.id AND e.matrix_cell_id=OLD.active_cell_id
 AND e.attempt=OLD.active_attempt AND e.message_id IS OLD.active_message_id AND e.generation_reserved_calls IS OLD.active_generation_reserved_calls
 AND e.generation_reserved_tokens IS OLD.active_generation_reserved_tokens AND e.generation_reserved_usd IS OLD.active_generation_reserved_usd))))
BEGIN SELECT RAISE(ABORT,'EVAL_EXECUTION_OWNER_INVALID'); END;
