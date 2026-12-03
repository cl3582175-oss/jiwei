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
 ELSE 0 END)
 OR (CASE WHEN json_valid(NEW.receipt) THEN
 json_type(NEW.receipt)='object' AND json_type(NEW.receipt,'$.vaultId')='text' AND length(json_extract(NEW.receipt,'$.vaultId'))>0
 AND json_extract(NEW.receipt,'$.jobId')=NEW.job_id AND json_extract(NEW.receipt,'$.status')='queued'
 AND json_type(NEW.receipt,'$.actualTargets')='array' AND json_array_length(NEW.receipt,'$.actualTargets')=1
 AND json_type(NEW.receipt,'$.unprocessed')='array' AND json_array_length(NEW.receipt,'$.unprocessed')=0
 AND EXISTS(SELECT 1 FROM jobs j JOIN change_previews p ON p.id=NEW.preview_id
 JOIN derived_payloads d ON d.id=p.impact_payload_id
 JOIN processing_recipe_selection s ON s.selector=CASE json_extract(CAST(d.bytes AS TEXT),'$.family')
   WHEN 'text' THEN 'strategy-text-projection-v1' WHEN 'document' THEN 'strategy-document-projection-v1'
   WHEN 'code' THEN 'strategy-code-projection-v1' WHEN 'table' THEN 'strategy-table-projection-v1'
   WHEN 'note' THEN 'strategy-native-projection-v1' WHEN 'recognition' THEN 'strategy-recognition-projection-v1'
   WHEN 'media' THEN 'strategy-media-projection-v1' WHEN 'subtitles' THEN 'strategy-subtitles-projection-v1' END
 JOIN processing_recipe_selection b ON b.selector=CASE json_extract(CAST(d.bytes AS TEXT),'$.family')
   WHEN 'text' THEN 'text-projection-v1' WHEN 'document' THEN 'document-projection-v1'
   WHEN 'code' THEN 'code-projection-v1' WHEN 'table' THEN 'table-projection-v1'
   WHEN 'note' THEN 'native-projection-v1' WHEN 'recognition' THEN 'recognition-projection-v1'
   WHEN 'media' THEN 'media-projection-v1' WHEN 'subtitles' THEN 'subtitles-projection-v1' END
 JOIN processing_recipes r ON r.id=s.recipe_id JOIN processing_recipes base ON base.id=b.recipe_id
 JOIN parser_profiles parser ON parser.id=json_extract(r.config,'$.parserProfileId')
 JOIN embedding_profiles model ON model.id=json_extract(r.config,'$.embeddingProfileId')
 JOIN embedding_compatibility_epochs epoch ON epoch.profile_id=model.id
 JOIN source_input_epochs source ON source.root_type=json_extract(CAST(d.bytes AS TEXT),'$.root.entityType')
   AND source.root_id=json_extract(CAST(d.bytes AS TEXT),'$.root.entityId')
 WHERE j.id=NEW.job_id AND j.kind='knowledge.reprocess' AND j.status='queued' AND p.action='reprocess' AND p.availability='available'
 AND p.consumed_at=NEW.created_at AND p.expires_at>NEW.created_at AND p.content_hash=NEW.request_hash
 AND p.base_manifest_id IS (SELECT manifest_id FROM active_index WHERE key='retrieval')
 AND p.payload_scope_key=d.scope_key AND d.scope_key=json_array('artifact','change_preview:'||p.id,'work-preview-v1')
 AND d.content_hash=p.content_hash AND p.content_hash=rag_sha256(d.bytes)
 AND CASE WHEN json_valid(j.payload) AND json_valid(CAST(d.bytes AS TEXT)) THEN
   json_extract(j.payload,'$.previewId')=p.id AND json_extract(j.payload,'$.actor')=NEW.actor
   AND json_extract(j.payload,'$.vaultId')=json_extract(NEW.receipt,'$.vaultId')
   AND json_type(j.payload,'$.slotRevision')='integer' AND json_extract(j.payload,'$.slotRevision')=s.revision
   AND json_extract(CAST(d.bytes AS TEXT),'$.version')='strategy-reprocess-v1'
   AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor
   AND json_extract(CAST(d.bytes AS TEXT),'$.vaultId')=json_extract(j.payload,'$.vaultId')
   AND json_extract(CAST(d.bytes AS TEXT),'$.root.vaultId')=json_extract(j.payload,'$.vaultId')
   AND json_extract(CAST(d.bytes AS TEXT),'$.root.entityType') IN ('source','note')
   AND json_extract(NEW.receipt,'$.actualTargets[0].vaultId')=json_extract(j.payload,'$.vaultId')
   AND json_extract(NEW.receipt,'$.actualTargets[0].entityType')=source.root_type
   AND json_extract(NEW.receipt,'$.actualTargets[0].entityId')=source.root_id
   AND json_extract(CAST(d.bytes AS TEXT),'$.request.type')='reprocess'
   AND json_extract(CAST(d.bytes AS TEXT),'$.request.strategy')='registered'
   AND json_extract(CAST(d.bytes AS TEXT),'$.request.selection.type')='ids'
   AND json_array_length(CAST(d.bytes AS TEXT),'$.request.selection.refs')=1
   AND json_extract(CAST(d.bytes AS TEXT),'$.request.selection.refs[0].vaultId')=json_extract(j.payload,'$.vaultId')
   AND json_extract(CAST(d.bytes AS TEXT),'$.request.selection.refs[0].entityType')=source.root_type
   AND json_extract(CAST(d.bytes AS TEXT),'$.request.selection.refs[0].entityId')=source.root_id
   AND json_extract(CAST(d.bytes AS TEXT),'$.request.constraintPolicy')='require_unique_mapping'
   AND json_extract(CAST(d.bytes AS TEXT),'$.request.recipeId')=r.id
   AND json_extract(CAST(d.bytes AS TEXT),'$.request.parserProfileId')=parser.id
   AND json_extract(CAST(d.bytes AS TEXT),'$.request.embeddingProfileId')=model.id
   AND json_extract(CAST(d.bytes AS TEXT),'$.request.sourceEpoch')=source.epoch
   AND json_extract(CAST(d.bytes AS TEXT),'$.original.sourceEpoch')=source.epoch
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.sourceEpoch')=source.epoch
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.policyEpoch')=(SELECT epoch FROM access_policy_revision WHERE singleton=1)
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.base.id')=b.recipe_id
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.base.revision')=b.revision
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.recipe.id')=r.id
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.recipe.hash')=r.config_hash AND r.config_hash=rag_sha256(r.config)
   AND json_extract(base.config,'$.parserProfileId')=parser.id AND json_extract(base.config,'$.embeddingProfileId')=model.id
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.embedding.id')=epoch.id
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.embedding.profile_hash')=model.profile_hash AND model.profile_hash=rag_sha256(model.profile)
   AND epoch.id=(SELECT id FROM embedding_compatibility_epochs e WHERE e.profile_id=model.id ORDER BY e.epoch DESC LIMIT 1)
   AND epoch.state='verified' AND (epoch.lease_expires_at IS NULL OR epoch.lease_expires_at>NEW.created_at)
   AND json_extract(model.profile,'$.model.mode')='local'
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.previewToken')=p.id
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.permissionHash')=p.permission_hash
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.configurationHash')=p.config_hash
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.expiresAt')=p.expires_at
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.budgetScope')='projection'
 ELSE 0 END)
 ELSE 0 END)
 OR coalesce((CASE WHEN json_valid(NEW.receipt) THEN
 json_type(NEW.receipt)='object' AND json_type(NEW.receipt,'$.vaultId')='text'
 AND length(json_extract(NEW.receipt,'$.vaultId'))>0
 AND json_extract(NEW.receipt,'$.jobId')=NEW.job_id AND json_extract(NEW.receipt,'$.status')='queued'
 AND json_type(NEW.receipt,'$.actualTargets')='array' AND json_array_length(NEW.receipt,'$.actualTargets')>0
 AND json_type(NEW.receipt,'$.unprocessed')='array' AND json_array_length(NEW.receipt,'$.unprocessed')=0
 AND EXISTS(SELECT 1 FROM jobs j JOIN change_previews p ON p.id=NEW.preview_id
 JOIN derived_payloads d ON d.id=p.impact_payload_id
 WHERE j.id=NEW.job_id AND j.kind='knowledge.health_check' AND j.status='queued'
 AND p.action='check_ai' AND p.availability='available' AND p.consumed_at=NEW.created_at
 AND p.expires_at>NEW.created_at AND p.content_hash=NEW.request_hash
 AND p.base_manifest_id IS (SELECT manifest_id FROM active_index WHERE key='retrieval')
 AND p.payload_scope_key=d.scope_key AND d.scope_key=json_array('artifact','change_preview:'||p.id,'work-preview-v1')
 AND d.content_hash=p.content_hash AND p.content_hash=rag_sha256(d.bytes)
 AND CASE WHEN json_valid(j.payload) AND json_valid(CAST(d.bytes AS TEXT)) THEN
   json_extract(j.payload,'$.vaultId')=json_extract(NEW.receipt,'$.vaultId')
   AND json_type(j.payload,'$.policyEpoch')='integer'
   AND json_extract(j.payload,'$.policyEpoch')=(SELECT epoch FROM access_policy_revision WHERE singleton=1)
   AND json_extract(j.payload,'$.work.previewId')=p.id AND json_extract(j.payload,'$.work.actor')=NEW.actor
   AND json_extract(j.payload,'$.work.requestHash')=NEW.request_hash
   AND json_extract(j.payload,'$.work.maxDurationMs')=900000
   AND json_extract(CAST(d.bytes AS TEXT),'$.version')='health-check-work-v1'
   AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor
   AND json_extract(CAST(d.bytes AS TEXT),'$.vaultId')=json_extract(j.payload,'$.vaultId')
   AND json_extract(CAST(d.bytes AS TEXT),'$.request.type')='check_ai'
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.job.vaultId')=json_extract(j.payload,'$.vaultId')
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.job.policyEpoch')=json_extract(j.payload,'$.policyEpoch')
   AND json(json_extract(CAST(d.bytes AS TEXT),'$.snapshot.job.targets'))=json(json_extract(j.payload,'$.targets'))
   AND json(json_extract(CAST(d.bytes AS TEXT),'$.snapshot.job.detectorSet'))=json(json_extract(j.payload,'$.detectorSet'))
   AND json(json_extract(CAST(d.bytes AS TEXT),'$.request.detectorSet'))=json(json_extract(j.payload,'$.detectorSet'))
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.active.manifest_id') IS p.base_manifest_id
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.active.sequence') IS (SELECT sequence FROM active_index WHERE key='retrieval')
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.configuration.detectorVersion')='health-local-v1'
   AND json_extract(CAST(d.bytes AS TEXT),'$.snapshot.configuration.execution')='local-only-no-model'
   AND rag_sha256(json_extract(CAST(d.bytes AS TEXT),'$.snapshot.configuration'))=p.config_hash
   AND rag_sha256(json_extract(CAST(d.bytes AS TEXT),'$.snapshot.authorizations'))=p.permission_hash
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.previewToken')=p.id
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.expiresAt')=p.expires_at
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.vaultId')=json_extract(j.payload,'$.vaultId')
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.permissionHash')=p.permission_hash
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.configurationHash')=p.config_hash
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.baseManifestId') IS p.base_manifest_id
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.cost.state')='known'
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.cost.value')=0
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.cost.unit')='USD'
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.budgetState')='within'
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.budget.maxTokens')=0
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.budget.maxModelCalls')=0
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.budget.maxCost')=0
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.budget.maxDurationMs')=900000
   AND json_extract(CAST(d.bytes AS TEXT),'$.preview.budget.currency')='USD'
   AND json(json_extract(CAST(d.bytes AS TEXT),'$.preview.budget'))=json(json_extract(CAST(d.bytes AS TEXT),'$.snapshot.configuration.budget'))
   AND json(json_extract(CAST(d.bytes AS TEXT),'$.preview.actualTargets'))=json(json_extract(NEW.receipt,'$.actualTargets'))
   AND json_array_length(j.payload,'$.targets')=json_array_length(NEW.receipt,'$.actualTargets')
   AND json_array_length(j.payload,'$.targets')=json_array_length(CAST(d.bytes AS TEXT),'$.snapshot.authorizations')
   AND json_array_length(j.payload,'$.targets')=(SELECT count(DISTINCT json_extract(t.value,'$.ref.entityType')||':'||json_extract(t.value,'$.ref.entityId')) FROM json_each(j.payload,'$.targets') t)
   AND json_type(j.payload,'$.detectorSet')='array' AND json_array_length(j.payload,'$.detectorSet') BETWEEN 1 AND 5
   AND NOT EXISTS(SELECT 1 FROM json_each(j.payload,'$.detectorSet') x WHERE x.type<>'text' OR x.value NOT IN ('processing','coverage','location','structure','truncation'))
   AND NOT EXISTS(SELECT 1 FROM json_each(j.payload,'$.targets') t
     LEFT JOIN source_input_epochs s ON s.root_type=json_extract(t.value,'$.ref.entityType') AND s.root_id=json_extract(t.value,'$.ref.entityId')
     LEFT JOIN json_each(NEW.receipt,'$.actualTargets') r ON r.key=t.key
     LEFT JOIN json_each(CAST(d.bytes AS TEXT),'$.snapshot.authorizations') a ON a.key=t.key
     WHERE s.epoch IS NOT json_extract(t.value,'$.epoch')
     OR json_extract(t.value,'$.ref.vaultId') IS NOT json_extract(j.payload,'$.vaultId')
     OR json_extract(r.value,'$.vaultId') IS NOT json_extract(j.payload,'$.vaultId')
     OR json_extract(r.value,'$.entityType') IS NOT s.root_type OR json_extract(r.value,'$.entityId') IS NOT s.root_id
     OR json_extract(a.value,'$.rootRef.vaultId') IS NOT json_extract(j.payload,'$.vaultId')
     OR json_extract(a.value,'$.rootRef.entityType') IS NOT s.root_type OR json_extract(a.value,'$.rootRef.entityId') IS NOT s.root_id
     OR json_extract(a.value,'$.purpose') IS NOT 'local_preview' OR json_extract(a.value,'$.sink.type') IS NOT 'local'
     OR json_extract(a.value,'$.decision') IS NOT 'allowed' OR json_extract(a.value,'$.policyEpoch') IS NOT json_extract(j.payload,'$.policyEpoch')
     OR json_extract(a.value,'$.conversationId') IS NOT NULL
     OR NOT (EXISTS(SELECT 1 FROM sources src WHERE s.root_type='source' AND src.id=s.root_id AND src.deleted_at IS NULL AND src.space<>'attachment')
       OR EXISTS(SELECT 1 FROM notes n WHERE s.root_type='note' AND n.id=s.root_id AND n.deleted_at IS NULL)))
 ELSE 0 END)
 ELSE 0 END),0))
BEGIN SELECT RAISE(ABORT,'WORK_CONFIRMATION_BINDING_INVALID'); END;
