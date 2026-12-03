CREATE TABLE `governance_actions` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`record_type` text NOT NULL,
	`id` text NOT NULL,
	`preview_id` text NOT NULL,
	`actor` text NOT NULL,
	`created_at` integer NOT NULL,
	`idempotency_key` text,
	`job_id` text,
	`draft_plan_preview_id` text GENERATED ALWAYS AS (CASE WHEN record_type='draft_confirmation' THEN preview_id END) VIRTUAL,
	`request_hash` text,
	`receipt` text,
	`binding_id` text,
	`gap_id` text,
	`from_version` integer,
	`to_version` integer,
	`from_status` text,
	`to_status` text,
	`safe_audit_id` text,
	`kind` text,
	`domain_hash` text,
	`action_hash` text,
	`payload_scope_key` text,
	`action_payload_id` text,
	`availability` text,
	FOREIGN KEY (`preview_id`) REFERENCES `change_previews`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`draft_plan_preview_id`) REFERENCES `draft_change_plans`(`preview_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`binding_id`) REFERENCES `semantic_review_bindings`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`gap_id`) REFERENCES `knowledge_gap_candidates`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`safe_audit_id`) REFERENCES `safe_audit_payloads`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`action_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "governance_actions_record_type" CHECK("governance_actions"."record_type" IN ('draft_confirmation','work_confirmation','semantic_confirmation',
      'similarity_confirmation','gap_confirmation','gap_preview','facade_preview')),
	CONSTRAINT "governance_actions_replay_fields" CHECK(
      ("governance_actions"."idempotency_key" IS NOT NULL) = ("governance_actions"."record_type" NOT IN ('gap_preview','facade_preview'))
      AND ("governance_actions"."job_id" IS NOT NULL) = ("governance_actions"."record_type" IN ('draft_confirmation','work_confirmation'))
      AND ("governance_actions"."request_hash" IS NOT NULL) = ("governance_actions"."record_type" IN ('work_confirmation','semantic_confirmation','similarity_confirmation'))
      AND ("governance_actions"."receipt" IS NOT NULL) = ("governance_actions"."record_type" IN ('draft_confirmation','work_confirmation','semantic_confirmation','similarity_confirmation'))
      AND ("governance_actions"."binding_id" IS NOT NULL) = ("governance_actions"."record_type"='semantic_confirmation')),
	CONSTRAINT "governance_actions_gap_fields" CHECK(
      ("governance_actions"."gap_id" IS NOT NULL) = ("governance_actions"."record_type" IN ('gap_confirmation','gap_preview'))
      AND ("governance_actions"."from_version" IS NOT NULL) = ("governance_actions"."record_type"='gap_confirmation')
      AND ("governance_actions"."to_version" IS NOT NULL) = ("governance_actions"."record_type"='gap_confirmation')
      AND ("governance_actions"."from_status" IS NOT NULL) = ("governance_actions"."record_type"='gap_confirmation')
      AND ("governance_actions"."to_status" IS NOT NULL) = ("governance_actions"."record_type"='gap_confirmation')
      AND ("governance_actions"."safe_audit_id" IS NOT NULL) = ("governance_actions"."record_type"='gap_confirmation')),
	CONSTRAINT "governance_actions_preview_fields" CHECK(
      ("governance_actions"."record_type" NOT IN ('gap_preview','facade_preview') OR "governance_actions"."id"="governance_actions"."preview_id")
      AND ("governance_actions"."kind" IS NOT NULL) = ("governance_actions"."record_type"='facade_preview')
      AND ("governance_actions"."domain_hash" IS NOT NULL) = ("governance_actions"."record_type"='facade_preview')
      AND ("governance_actions"."action_hash" IS NOT NULL) = ("governance_actions"."record_type"='facade_preview')
      AND ("governance_actions"."payload_scope_key" IS NOT NULL) = ("governance_actions"."record_type"='facade_preview')
      AND ("governance_actions"."availability" IS NOT NULL) = ("governance_actions"."record_type"='facade_preview')
      AND ("governance_actions"."action_payload_id" IS NULL OR "governance_actions"."record_type"='facade_preview')
      AND ("governance_actions"."record_type"<>'facade_preview' OR "governance_actions"."availability" IN ('available','unavailable'))
      AND ("governance_actions"."record_type"<>'facade_preview' OR "governance_actions"."availability"='unavailable' OR "governance_actions"."action_payload_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `governance_actions_identity` ON `governance_actions` (`record_type`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `governance_actions_preview` ON `governance_actions` (`preview_id`,`record_type`);--> statement-breakpoint
CREATE UNIQUE INDEX `governance_actions_replay` ON `governance_actions` (`record_type`,`actor`,`idempotency_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `governance_actions_job` ON `governance_actions` (`job_id`,`record_type`) WHERE "governance_actions"."job_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `governance_actions_gap_version` ON `governance_actions` (`gap_id`,`to_version`) WHERE "governance_actions"."to_version" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `governance_actions_gap` ON `governance_actions` (`gap_id`,`record_type`) WHERE "governance_actions"."gap_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `governance_actions_actor_sequence` ON `governance_actions` (`record_type`,`actor`,`sequence`);--> statement-breakpoint
CREATE INDEX `governance_actions_action_payload` ON `governance_actions` (`action_payload_id`) WHERE "governance_actions"."action_payload_id" IS NOT NULL;--> statement-breakpoint
-- Copy stored rows before installing the checks for new writes. A retained
-- receipt can outlive its preview payload and its original queued job state.
INSERT INTO governance_actions(record_type,sequence,id,preview_id,gap_id,actor,idempotency_key,from_version,to_version,from_status,to_status,safe_audit_id,created_at)
SELECT 'gap_confirmation',sequence,id,preview_id,gap_id,actor,idempotency_key,from_version,to_version,from_status,to_status,safe_audit_id,created_at
FROM knowledge_gap_status_confirmations;
--> statement-breakpoint
-- Preserve the previously allocated gap sequence watermark.
INSERT INTO sqlite_sequence(name,seq)
SELECT 'governance_actions',seq FROM sqlite_sequence
WHERE name='knowledge_gap_status_confirmations'
AND NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='governance_actions');
--> statement-breakpoint
UPDATE sqlite_sequence SET seq=MAX(seq,COALESCE(
 (SELECT seq FROM sqlite_sequence WHERE name='knowledge_gap_status_confirmations'),0))
WHERE name='governance_actions';
--> statement-breakpoint
INSERT INTO governance_actions(record_type,id,preview_id,actor,idempotency_key,job_id,receipt,created_at)
SELECT 'draft_confirmation',id,preview_id,actor,idempotency_key,job_id,receipt,created_at
FROM draft_change_confirmations;
--> statement-breakpoint
INSERT INTO governance_actions(record_type,id,preview_id,actor,idempotency_key,job_id,request_hash,receipt,created_at)
SELECT 'work_confirmation',id,preview_id,actor,idempotency_key,job_id,request_hash,receipt,created_at
FROM knowledge_work_confirmations;
--> statement-breakpoint
INSERT INTO governance_actions(record_type,id,preview_id,binding_id,actor,idempotency_key,request_hash,receipt,created_at)
SELECT 'semantic_confirmation',id,preview_id,binding_id,actor,idempotency_key,request_hash,receipt,created_at
FROM semantic_review_confirmations;
--> statement-breakpoint
INSERT INTO governance_actions(record_type,id,preview_id,actor,idempotency_key,request_hash,receipt,created_at)
SELECT 'similarity_confirmation',id,preview_id,actor,idempotency_key,request_hash,receipt,created_at
FROM similarity_governance_confirmations;
--> statement-breakpoint
INSERT INTO governance_actions(record_type,preview_id,id,gap_id,actor,created_at)
SELECT 'gap_preview',id,id,gap_id,actor,created_at
FROM knowledge_gap_status_preview_bindings;
--> statement-breakpoint
INSERT INTO governance_actions(record_type,id,preview_id,actor,kind,domain_hash,action_hash,payload_scope_key,action_payload_id,availability,created_at)
SELECT 'facade_preview',preview_id,preview_id,actor,kind,domain_hash,action_hash,payload_scope_key,action_payload_id,availability,created_at
FROM governance_preview_bindings;
--> statement-breakpoint
DROP TABLE knowledge_gap_status_confirmations;
--> statement-breakpoint
-- Keep domain read shapes stable across upgraded vaults and older read-only
-- backups. These views own no data and expose no write triggers.
CREATE VIEW knowledge_gap_status_confirmations AS
SELECT sequence,id,preview_id,gap_id,actor,idempotency_key,from_version,to_version,from_status,to_status,safe_audit_id,created_at
FROM governance_actions WHERE record_type='gap_confirmation';
--> statement-breakpoint
DROP TABLE draft_change_confirmations;
--> statement-breakpoint
CREATE VIEW draft_change_confirmations AS
SELECT id,preview_id,actor,idempotency_key,job_id,receipt,created_at
FROM governance_actions WHERE record_type='draft_confirmation';
--> statement-breakpoint
DROP TABLE knowledge_work_confirmations;
--> statement-breakpoint
CREATE VIEW knowledge_work_confirmations AS
SELECT id,preview_id,actor,idempotency_key,job_id,request_hash,receipt,created_at
FROM governance_actions WHERE record_type='work_confirmation';
--> statement-breakpoint
DROP TABLE semantic_review_confirmations;
--> statement-breakpoint
CREATE VIEW semantic_review_confirmations AS
SELECT id,preview_id,binding_id,actor,idempotency_key,request_hash,receipt,created_at
FROM governance_actions WHERE record_type='semantic_confirmation';
--> statement-breakpoint
DROP TABLE similarity_governance_confirmations;
--> statement-breakpoint
CREATE VIEW similarity_governance_confirmations AS
SELECT id,preview_id,actor,idempotency_key,request_hash,receipt,created_at
FROM governance_actions WHERE record_type='similarity_confirmation';
--> statement-breakpoint
DROP TABLE knowledge_gap_status_preview_bindings;
--> statement-breakpoint
CREATE VIEW knowledge_gap_status_preview_bindings AS
SELECT id,gap_id,actor,created_at
FROM governance_actions WHERE record_type='gap_preview';
--> statement-breakpoint
DROP TABLE governance_preview_bindings;
--> statement-breakpoint
CREATE VIEW governance_preview_bindings AS
SELECT preview_id,actor,kind,domain_hash,action_hash,payload_scope_key,action_payload_id,availability,created_at
FROM governance_actions WHERE record_type='facade_preview';
--> statement-breakpoint
CREATE TRIGGER governance_actions_draft_confirmation_validate BEFORE INSERT ON governance_actions
WHEN NEW.record_type='draft_confirmation' AND (
 length(NEW.actor)=0 OR length(NEW.idempotency_key)<16 OR length(NEW.idempotency_key)>128
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR NOT EXISTS(SELECT 1 FROM draft_change_plans c JOIN change_previews p ON p.id=c.preview_id JOIN jobs j ON j.id=NEW.job_id
   WHERE c.preview_id=NEW.preview_id AND c.actor=NEW.actor AND c.availability='available' AND c.plan_payload_id IS NOT NULL
   AND p.consumed_at=NEW.created_at AND p.expires_at>NEW.created_at AND p.availability='available'
   AND j.kind='health.correction' AND j.status='queued'
   AND CASE WHEN json_valid(j.payload) THEN json_extract(j.payload,'$.previewId')=c.preview_id ELSE 0 END
   AND CASE WHEN json_valid(NEW.receipt) THEN json_extract(NEW.receipt,'$.candidateManifestId')=c.candidate_manifest_id
     AND json_extract(NEW.receipt,'$.purpose')='health_correction' AND json_extract(NEW.receipt,'$.state')='building'
     AND json_extract(NEW.receipt,'$.job.jobId')=NEW.job_id ELSE 0 END)
)
BEGIN SELECT RAISE(ABORT,'DRAFT_CHANGE_CONFIRMATION_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER governance_actions_work_confirmation_validate BEFORE INSERT ON governance_actions
WHEN NEW.record_type='work_confirmation' AND (
 length(NEW.id)=0 OR length(NEW.actor)=0 OR length(NEW.actor)>128 OR length(NEW.idempotency_key)<16 OR length(NEW.idempotency_key)>128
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
)
BEGIN SELECT RAISE(ABORT,'WORK_CONFIRMATION_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER governance_actions_semantic_confirmation_validate BEFORE INSERT ON governance_actions
WHEN NEW.record_type='semantic_confirmation' AND (
 length(NEW.idempotency_key)<16 OR length(NEW.idempotency_key)>128 OR length(NEW.request_hash)<>64 OR NEW.request_hash GLOB '*[^0-9a-f]*'
 OR NOT EXISTS(SELECT 1 FROM change_previews p JOIN semantic_review_bindings b ON b.id=NEW.binding_id
 JOIN derived_payloads d ON d.id=p.impact_payload_id
 WHERE p.id=NEW.preview_id AND p.action='semantic_review' AND p.availability='available' AND p.consumed_at=NEW.created_at AND p.expires_at>NEW.created_at
 AND p.content_hash=NEW.request_hash AND b.actor=NEW.actor AND d.scope_key=p.payload_scope_key AND d.content_hash=p.content_hash AND d.content_hash=rag_sha256(d.bytes)
 AND CASE WHEN json_valid(NEW.receipt) AND json_valid(CAST(d.bytes AS TEXT)) THEN
 json_extract(NEW.receipt,'$.auditId')=NEW.id AND json_extract(NEW.receipt,'$.subject.id')=b.id
 AND json_extract(NEW.receipt,'$.subject.kind')=CASE WHEN b.claim_id IS NOT NULL THEN 'claim' ELSE 'conflict' END
 AND json_extract(NEW.receipt,'$.createdAt')=NEW.created_at
 AND json_extract(CAST(d.bytes AS TEXT),'$.preview.subject.id')=b.id
 AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor
 AND ((json_extract(CAST(d.bytes AS TEXT),'$.preview.action') IN ('create_claim','compare_claims') AND json_extract(NEW.receipt,'$.version')=0)
 OR EXISTS(SELECT 1 FROM semantic_review_events e WHERE e.preview_id=p.id AND e.binding_id=b.id AND e.version=json_extract(NEW.receipt,'$.version')))
 ELSE 0 END)
)
BEGIN SELECT RAISE(ABORT,'SEMANTIC_CONFIRMATION_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER governance_actions_similarity_confirmation_validate BEFORE INSERT ON governance_actions
WHEN NEW.record_type='similarity_confirmation' AND (
 length(NEW.idempotency_key)<16 OR length(NEW.idempotency_key)>128 OR length(NEW.request_hash)<>64 OR NEW.request_hash GLOB '*[^0-9a-f]*'
 OR NOT EXISTS(SELECT 1 FROM change_previews p JOIN derived_payloads d ON d.id=p.impact_payload_id
 WHERE p.id=NEW.preview_id AND p.action='similarity_review' AND p.availability='available' AND p.consumed_at=NEW.created_at AND p.expires_at>NEW.created_at
 AND d.scope_key=p.payload_scope_key AND d.content_hash=p.content_hash AND d.content_hash=rag_sha256(d.bytes) AND p.content_hash=NEW.request_hash
 AND CASE WHEN json_valid(NEW.receipt) AND json_valid(CAST(d.bytes AS TEXT)) THEN
 json_extract(NEW.receipt,'$.auditId')=NEW.id AND json_extract(NEW.receipt,'$.createdAt')=NEW.created_at
 AND json_array_length(NEW.receipt,'$.changes')=(SELECT count(DISTINCT json_extract(c.value,'$.groupId')) FROM json_each(NEW.receipt,'$.changes') c)
 AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor
 AND json_array_length(NEW.receipt,'$.changes')=CASE json_extract(CAST(d.bytes AS TEXT),'$.action.action') WHEN 'create_groups'
 THEN json_array_length(CAST(d.bytes AS TEXT),'$.definitions') ELSE 1 END
 AND NOT EXISTS(SELECT 1 FROM json_each(NEW.receipt,'$.changes') c WHERE NOT EXISTS(SELECT 1 FROM similarity_group_bindings b
 WHERE b.id=json_extract(c.value,'$.groupId') AND b.actor=NEW.actor AND b.availability='available'
 AND ((json_extract(CAST(d.bytes AS TEXT),'$.action.action')='create_groups' AND json_extract(c.value,'$.version')=0
 AND json_extract(c.value,'$.eventId') IS NULL AND EXISTS(SELECT 1 FROM json_each(CAST(d.bytes AS TEXT),'$.definitions') v WHERE json_extract(v.value,'$.id')=b.id))
 OR EXISTS(SELECT 1 FROM similarity_review_events e WHERE e.preview_id=p.id AND e.group_id=b.id AND e.version=json_extract(c.value,'$.version') AND e.id=json_extract(c.value,'$.eventId')))))
 ELSE 0 END)
)
BEGIN SELECT RAISE(ABORT,'SIMILARITY_CONFIRMATION_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER governance_actions_gap_confirmation_validate BEFORE INSERT ON governance_actions
WHEN NEW.record_type='gap_confirmation' AND (
 NEW.to_version<>NEW.from_version+1 OR NEW.to_status NOT IN ('confirmed','dismissed','resolved','deferred')
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR NOT EXISTS(SELECT 1 FROM knowledge_gap_candidates g JOIN knowledge_gap_status_preview_bindings b ON b.gap_id=g.id
 JOIN change_previews p ON p.id=b.id JOIN derived_payloads d ON d.id=p.impact_payload_id
 JOIN safe_audit_payloads a ON a.id=NEW.safe_audit_id
 WHERE g.id=NEW.gap_id AND g.actor=NEW.actor AND g.version=NEW.from_version AND g.review_status=NEW.from_status
 AND g.availability='available' AND b.id=NEW.preview_id AND b.actor=NEW.actor
 AND p.action='gap_status' AND p.availability='available' AND p.consumed_at=NEW.created_at AND p.expires_at>NEW.created_at
 AND d.scope_key=p.payload_scope_key AND d.content_hash=p.content_hash AND rag_sha256(d.bytes)=d.content_hash
 AND a.action='gap_status' AND a.result='confirmed' AND a.safe_ref=json_array('knowledge_gap_candidate',g.id)
 AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) THEN json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor
 AND json_extract(CAST(d.bytes AS TEXT),'$.action.gapId')=g.id
 AND json_extract(CAST(d.bytes AS TEXT),'$.action.expectedVersion')=NEW.from_version
 AND json_extract(CAST(d.bytes AS TEXT),'$.action.status')=NEW.to_status ELSE 0 END)
)
BEGIN SELECT RAISE(ABORT,'GAP_CONFIRMATION_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER governance_actions_gap_preview_validate BEFORE INSERT ON governance_actions
WHEN NEW.record_type='gap_preview' AND (
 NOT EXISTS(SELECT 1 FROM knowledge_gap_candidates g JOIN change_previews p ON p.id=NEW.id
 JOIN derived_payloads d ON d.id=p.impact_payload_id
 WHERE g.id=NEW.gap_id AND g.actor=NEW.actor AND g.availability='available' AND p.action='gap_status'
 AND p.availability='available' AND p.consumed_at IS NULL
 AND p.payload_scope_key=json_array('artifact','change_preview:'||p.id,'knowledge-gap-status-preview-v1')
 AND d.scope_key=p.payload_scope_key AND d.content_hash=p.content_hash AND rag_sha256(d.bytes)=d.content_hash
 AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) THEN json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor
 AND json_extract(CAST(d.bytes AS TEXT),'$.action.gapId')=NEW.gap_id
 AND json_extract(CAST(d.bytes AS TEXT),'$.action.expectedVersion')=g.version ELSE 0 END)
)
BEGIN SELECT RAISE(ABORT,'GAP_PREVIEW_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER governance_actions_facade_preview_validate BEFORE INSERT ON governance_actions
WHEN NEW.record_type='facade_preview' AND (
 NEW.kind NOT IN ('similarity_mark','preferred_source','history_restore')
 OR length(NEW.actor) NOT BETWEEN 1 AND 128
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at NOT BETWEEN 0 AND 9007199254740991
 OR NEW.availability<>'available' OR NEW.action_payload_id IS NULL
 OR length(NEW.domain_hash)<>64 OR NEW.domain_hash GLOB '*[^0-9a-f]*'
 OR length(NEW.action_hash)<>64 OR NEW.action_hash GLOB '*[^0-9a-f]*'
 OR NOT EXISTS(SELECT 1 FROM change_previews p JOIN derived_payloads d ON d.id=NEW.action_payload_id
 JOIN derived_payloads f ON f.id=p.impact_payload_id
 WHERE p.id=NEW.preview_id AND p.availability='available' AND p.consumed_at IS NULL AND p.expires_at>NEW.created_at
 AND p.content_hash=NEW.domain_hash AND p.payload_scope_key=NEW.payload_scope_key
 AND d.scope_key=NEW.payload_scope_key AND d.content_hash=NEW.action_hash AND d.content_hash=rag_sha256(d.bytes)
 AND f.scope_key=p.payload_scope_key AND f.content_hash=rag_sha256(f.bytes)
 AND (NEW.kind='history_restore' OR f.content_hash=p.content_hash)
 AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) AND json_valid(CAST(f.bytes AS TEXT)) THEN
 json_extract(CAST(d.bytes AS TEXT),'$.schemaVersion')='governance-facade-v1'
 AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor
 AND json_extract(CAST(d.bytes AS TEXT),'$.previewToken')=p.id
 AND json_extract(CAST(d.bytes AS TEXT),'$.domainHash')=p.content_hash
 AND json_extract(CAST(d.bytes AS TEXT),'$.action.type')=NEW.kind
 AND json_extract(CAST(f.bytes AS TEXT),'$.actor')=NEW.actor
 AND json_extract(CAST(f.bytes AS TEXT),'$.vaultId')=json_extract(CAST(d.bytes AS TEXT),'$.action.vaultId')
 AND CASE NEW.kind WHEN 'similarity_mark' THEN p.action='similarity_review'
 AND json_extract(CAST(f.bytes AS TEXT),'$.action.action')='review_group'
 AND json_extract(CAST(f.bytes AS TEXT),'$.action.review.note')=json_extract(CAST(d.bytes AS TEXT),'$.action.reason')
 AND json_extract(CAST(f.bytes AS TEXT),'$.action.groupId')=json_extract(CAST(d.bytes AS TEXT),'$.action.groupId')
 AND json_extract(CAST(f.bytes AS TEXT),'$.action.expectedVersion')=json_extract(CAST(d.bytes AS TEXT),'$.action.expectedVersion')
 AND json_extract(CAST(f.bytes AS TEXT),'$.action.review.decision')=json_extract(CAST(d.bytes AS TEXT),'$.action.decision')
 WHEN 'preferred_source' THEN p.action='similarity_review'
 AND json_extract(CAST(f.bytes AS TEXT),'$.action.action')='review_group'
 AND json_extract(CAST(f.bytes AS TEXT),'$.action.review.note')=json_extract(CAST(d.bytes AS TEXT),'$.action.reason')
 AND json_array_length(CAST(d.bytes AS TEXT),'$.action.refs') BETWEEN 2 AND 200
 AND EXISTS(SELECT 1 FROM similarity_group_members m WHERE m.group_id=json_extract(CAST(f.bytes AS TEXT),'$.action.groupId')
 AND m.id=json_extract(CAST(f.bytes AS TEXT),'$.action.review.preferredMemberId')
 AND m.root_type=json_extract(CAST(d.bytes AS TEXT),'$.action.preferred.entityType')
 AND m.root_id=json_extract(CAST(d.bytes AS TEXT),'$.action.preferred.entityId')
 AND json_extract(CAST(d.bytes AS TEXT),'$.action.preferred.vaultId')=json_extract(CAST(f.bytes AS TEXT),'$.vaultId'))
 AND NOT EXISTS(SELECT 1 FROM json_each(CAST(d.bytes AS TEXT),'$.action.refs') r
 WHERE json_extract(r.value,'$.vaultId')<>json_extract(CAST(f.bytes AS TEXT),'$.vaultId')
 OR NOT EXISTS(SELECT 1 FROM similarity_group_members m WHERE m.group_id=json_extract(CAST(f.bytes AS TEXT),'$.action.groupId')
 AND m.root_type=json_extract(r.value,'$.entityType') AND m.root_id=json_extract(r.value,'$.entityId')))
 AND NOT EXISTS(SELECT 1 FROM similarity_group_members m WHERE m.group_id=json_extract(CAST(f.bytes AS TEXT),'$.action.groupId')
 AND NOT EXISTS(SELECT 1 FROM json_each(CAST(d.bytes AS TEXT),'$.action.refs') r
 WHERE m.root_type=json_extract(r.value,'$.entityType') AND m.root_id=json_extract(r.value,'$.entityId')))
 WHEN 'history_restore' THEN p.action='rollback'
 AND json_extract(CAST(f.bytes AS TEXT),'$.memberHash')=p.content_hash
 AND json_extract(CAST(d.bytes AS TEXT),'$.action.ref.vaultId')=json_extract(CAST(f.bytes AS TEXT),'$.vaultId')
 AND json_extract(CAST(f.bytes AS TEXT),'$.reason')=json_extract(CAST(d.bytes AS TEXT),'$.action.reason')
 AND EXISTS(SELECT 1 FROM index_manifest_entries e WHERE e.manifest_id=json_extract(CAST(f.bytes AS TEXT),'$.candidateId')
 AND e.revision_id=json_extract(CAST(d.bytes AS TEXT),'$.action.revisionId')
 AND e.root_type=json_extract(CAST(d.bytes AS TEXT),'$.action.ref.entityType')
 AND e.root_id=json_extract(CAST(d.bytes AS TEXT),'$.action.ref.entityId'))
 ELSE 0 END
 ELSE 0 END)
)
BEGIN SELECT RAISE(ABORT,'GOVERNANCE_FACADE_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER governance_actions_immutable BEFORE UPDATE ON governance_actions
WHEN OLD.record_type NOT IN ('work_confirmation','facade_preview')
 OR NEW.sequence IS NOT OLD.sequence OR NEW.record_type IS NOT OLD.record_type
 OR NEW.id IS NOT OLD.id OR NEW.preview_id IS NOT OLD.preview_id OR NEW.actor IS NOT OLD.actor
 OR NEW.created_at IS NOT OLD.created_at OR NEW.idempotency_key IS NOT OLD.idempotency_key
 OR NEW.job_id IS NOT OLD.job_id OR NEW.request_hash IS NOT OLD.request_hash OR NEW.receipt IS NOT OLD.receipt
 OR NEW.kind IS NOT OLD.kind OR NEW.domain_hash IS NOT OLD.domain_hash OR NEW.action_hash IS NOT OLD.action_hash
 OR (NEW.action_payload_id IS NOT NULL AND NEW.action_payload_id IS NOT OLD.action_payload_id)
 OR (OLD.availability='unavailable' AND NEW.availability IS NOT OLD.availability)
BEGIN SELECT CASE OLD.record_type
  WHEN 'work_confirmation' THEN RAISE(ABORT,'WORK_CONFIRMATION_IMMUTABLE')
  WHEN 'draft_confirmation' THEN RAISE(ABORT,'DRAFT_CHANGE_IMMUTABLE')
  WHEN 'semantic_confirmation' THEN RAISE(ABORT,'SEMANTIC_REVIEW_IMMUTABLE')
  WHEN 'similarity_confirmation' THEN RAISE(ABORT,'SIMILARITY_IMMUTABLE')
  WHEN 'gap_confirmation' THEN RAISE(ABORT,'GAP_CONFIRMATION_IMMUTABLE')
  WHEN 'gap_preview' THEN RAISE(ABORT,'GAP_PREVIEW_IMMUTABLE')
  WHEN 'facade_preview' THEN RAISE(ABORT,'GOVERNANCE_FACADE_IMMUTABLE')
  ELSE RAISE(ABORT,'GOVERNANCE_ACTION_IMMUTABLE')
 END; END;
--> statement-breakpoint
CREATE TRIGGER governance_actions_retain BEFORE DELETE ON governance_actions
BEGIN SELECT CASE OLD.record_type
  WHEN 'work_confirmation' THEN RAISE(ABORT,'WORK_CONFIRMATION_IMMUTABLE')
  WHEN 'draft_confirmation' THEN RAISE(ABORT,'DRAFT_CHANGE_IMMUTABLE')
  WHEN 'semantic_confirmation' THEN RAISE(ABORT,'SEMANTIC_REVIEW_IMMUTABLE')
  WHEN 'similarity_confirmation' THEN RAISE(ABORT,'SIMILARITY_IMMUTABLE')
  WHEN 'gap_confirmation' THEN RAISE(ABORT,'GAP_CONFIRMATION_IMMUTABLE')
  WHEN 'gap_preview' THEN RAISE(ABORT,'GAP_PREVIEW_IMMUTABLE')
  WHEN 'facade_preview' THEN RAISE(ABORT,'GOVERNANCE_FACADE_IMMUTABLE')
  ELSE RAISE(ABORT,'GOVERNANCE_ACTION_IMMUTABLE')
 END; END;
--> statement-breakpoint
CREATE TRIGGER governance_actions_detach AFTER UPDATE OF availability ON governance_actions
WHEN NEW.record_type='facade_preview' AND NEW.availability='unavailable' AND NEW.action_payload_id IS NOT NULL
BEGIN UPDATE governance_actions SET action_payload_id=NULL WHERE sequence=NEW.sequence; END;
--> statement-breakpoint
CREATE TRIGGER governance_actions_payload_scope_immutable BEFORE UPDATE ON governance_actions
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER governance_actions_payload_owner_insert BEFORE INSERT ON governance_actions
WHEN NEW.record_type='facade_preview' AND (
 NEW.payload_scope_key IS NOT (SELECT p.payload_scope_key FROM change_previews p WHERE p.id=NEW.preview_id)
 OR (NEW.action_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.action_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash))
)
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER governance_actions_payload_owner_update BEFORE UPDATE ON governance_actions
WHEN NEW.record_type='facade_preview' AND (
 NEW.payload_scope_key IS NOT (SELECT p.payload_scope_key FROM change_previews p WHERE p.id=NEW.preview_id)
 OR (NEW.action_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.action_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash))
)
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
-- Reject REPLACE even on connections where recursive triggers are disabled.
CREATE TRIGGER governance_actions_no_replace BEFORE INSERT ON governance_actions
WHEN EXISTS(SELECT 1 FROM governance_actions WHERE sequence=NEW.sequence)
 OR EXISTS(SELECT 1 FROM governance_actions WHERE record_type=NEW.record_type AND id=NEW.id)
 OR EXISTS(SELECT 1 FROM governance_actions WHERE record_type=NEW.record_type AND preview_id=NEW.preview_id)
 OR EXISTS(SELECT 1 FROM governance_actions WHERE record_type=NEW.record_type AND actor=NEW.actor AND idempotency_key=NEW.idempotency_key)
 OR EXISTS(SELECT 1 FROM governance_actions WHERE record_type=NEW.record_type AND job_id=NEW.job_id)
 OR EXISTS(SELECT 1 FROM governance_actions WHERE gap_id=NEW.gap_id AND to_version=NEW.to_version AND to_version IS NOT NULL)
BEGIN SELECT CASE NEW.record_type
  WHEN 'work_confirmation' THEN RAISE(ABORT,'WORK_CONFIRMATION_IMMUTABLE')
  WHEN 'draft_confirmation' THEN RAISE(ABORT,'DRAFT_CHANGE_IMMUTABLE')
  WHEN 'semantic_confirmation' THEN RAISE(ABORT,'SEMANTIC_REVIEW_IMMUTABLE')
  WHEN 'similarity_confirmation' THEN RAISE(ABORT,'SIMILARITY_IMMUTABLE')
  WHEN 'gap_confirmation' THEN RAISE(ABORT,'GAP_CONFIRMATION_IMMUTABLE')
  WHEN 'gap_preview' THEN RAISE(ABORT,'GAP_PREVIEW_IMMUTABLE')
  WHEN 'facade_preview' THEN RAISE(ABORT,'GOVERNANCE_FACADE_IMMUTABLE')
  ELSE RAISE(ABORT,'GOVERNANCE_ACTION_IMMUTABLE')
 END; END;
