ALTER TABLE `eval_runs` ADD `answer_embedding_reserved_usd` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `active_answer_embedding_reserved_usd` real DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TRIGGER eval_answer_embedding_reservation_insert BEFORE INSERT ON eval_runs
WHEN NEW.answer_embedding_reserved_usd!=0 OR NEW.active_answer_embedding_reserved_usd!=0
BEGIN SELECT RAISE(ABORT,'EVAL_EXECUTION_OWNER_INVALID'); END;
--> statement-breakpoint
-- The answer's embedding spend is a subset of the existing physical-send
-- reservation. Retain that subset across canceled and retried attempts.
CREATE TRIGGER eval_answer_embedding_reservation_update
BEFORE UPDATE OF answer_embedding_reserved_usd,active_answer_embedding_reserved_usd,
 generation_reserved_usd,active_generation_reserved_usd,active_execution_id ON eval_runs
WHEN typeof(NEW.answer_embedding_reserved_usd) NOT IN ('integer','real')
 OR typeof(NEW.active_answer_embedding_reserved_usd) NOT IN ('integer','real')
 OR NEW.answer_embedding_reserved_usd<OLD.answer_embedding_reserved_usd
 OR NEW.answer_embedding_reserved_usd>COALESCE(NEW.generation_reserved_usd,0)
 OR NEW.active_answer_embedding_reserved_usd<0
 OR NEW.active_answer_embedding_reserved_usd>COALESCE(NEW.active_generation_reserved_usd,0)
 OR ((NEW.active_execution_id IS NULL OR NEW.active_execution_id IS NOT OLD.active_execution_id) AND NEW.active_answer_embedding_reserved_usd!=0)
 OR (NEW.active_execution_id IS NOT NULL AND NEW.active_execution_id IS OLD.active_execution_id
   AND abs((NEW.active_answer_embedding_reserved_usd-OLD.active_answer_embedding_reserved_usd)
          -(NEW.answer_embedding_reserved_usd-OLD.answer_embedding_reserved_usd))>0.000000000001)
 OR (NEW.answer_embedding_reserved_usd!=OLD.answer_embedding_reserved_usd AND (
   NEW.active_execution_id IS NULL OR NEW.active_execution_id IS NOT OLD.active_execution_id
   OR NEW.active_message_id IS NULL OR NEW.generation_reserved_calls-OLD.generation_reserved_calls!=1
   OR NEW.generation_reserved_tokens<=OLD.generation_reserved_tokens
   OR abs((NEW.generation_reserved_usd-OLD.generation_reserved_usd)
          -(NEW.answer_embedding_reserved_usd-OLD.answer_embedding_reserved_usd))>0.000000000001
   OR NOT EXISTS (
     SELECT 1 FROM eval_plans p JOIN eval_expected_matrix m ON m.id=NEW.active_cell_id AND m.plan_id=p.id
     JOIN json_each(p.configurations) config ON json_extract(config.value,'$.id')=m.configuration_id
     JOIN index_manifests i ON i.id=json_extract(config.value,'$.manifestId')
     JOIN embedding_profiles ep ON ep.id=i.embedding_profile_id
     JOIN embedding_compatibility_epochs epoch ON epoch.id=i.compatibility_epoch AND epoch.profile_id=ep.id
     JOIN jobs j ON j.id=NEW.job_id
     JOIN change_previews v ON v.id=json_extract(j.payload,'$.previewId')
     JOIN derived_payloads d ON d.id=v.impact_payload_id
     JOIN json_each(CASE WHEN json_valid(CAST(d.bytes AS TEXT))
       THEN json_extract(CAST(d.bytes AS TEXT),'$.cloudEmbeddingQuotes') END) q ON q.key=m.configuration_id
     JOIN providers provider ON provider.id=json_extract(q.value,'$.providerId')
     WHERE p.id=NEW.eval_plan_id AND p.evaluation_mode='answer' AND p.model_binding IS NOT NULL
       AND json_extract(i.vector_binding,'$.state')='available' AND json_extract(ep.profile,'$.model.mode')='remote'
       AND j.kind='knowledge.evaluate' AND j.status='running' AND v.action='evaluate'
       AND v.availability='available' AND v.consumed_at IS NOT NULL
       AND v.config_hash=p.control_hash AND d.scope_key=v.payload_scope_key
       AND d.content_hash=v.content_hash AND rag_sha256(d.bytes)=v.content_hash
       AND json_extract(CAST(d.bytes AS TEXT),'$.planHash')=p.plan_hash
       AND json_extract(q.value,'$.profileId')=ep.id AND json_extract(q.value,'$.compatibilityEpoch')=epoch.id
       AND epoch.state='verified' AND provider.enabled=1 AND provider.deleted_at IS NULL
       AND provider.updated_at=json_extract(q.value,'$.providerUpdatedAt')
       AND provider.id=json_extract(ep.profile,'$.model.credentialRef')
       AND rag_sha256(provider.base_url)=json_extract(q.value,'$.endpointIdentity')
       AND json_extract(ep.profile,'$.model.endpointIdentity')=json_extract(q.value,'$.endpointIdentity')
       AND json_extract(ep.profile,'$.model.requested')=json_extract(q.value,'$.model')
       AND json_extract(ep.profile,'$.maxInputTokens.value')=json_extract(q.value,'$.maxInputTokens')
       AND NEW.generation_reserved_tokens-OLD.generation_reserved_tokens<=json_extract(q.value,'$.maxInputTokens')
       AND (
         abs((NEW.answer_embedding_reserved_usd-OLD.answer_embedding_reserved_usd)
             -(NEW.generation_reserved_tokens-OLD.generation_reserved_tokens)*json_extract(q.value,'$.inputUsdPerMillion')/1000000.0)<=0.000000000001
         OR (NEW.generation_reserved_tokens-OLD.generation_reserved_tokens=json_extract(q.value,'$.maxInputTokens')
          AND abs((NEW.answer_embedding_reserved_usd-OLD.answer_embedding_reserved_usd)
                  -json_extract(q.value,'$.tokenizerRequestUsd'))<=0.000000000001)
       )
   )
 ))
BEGIN SELECT RAISE(ABORT,'EVAL_EXECUTION_OWNER_INVALID'); END;
