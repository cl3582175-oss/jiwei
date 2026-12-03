CREATE TABLE `knowledge_gap_source_bindings` (
	`id` text PRIMARY KEY NOT NULL,
	`gap_id` text NOT NULL,
	`actor` text NOT NULL,
	`trace_id` text NOT NULL,
	`query_plan_id` text NOT NULL,
	`retrieval_run_id` text NOT NULL,
	`event_sequence` integer NOT NULL,
	`facet_ref` text NOT NULL,
	`basis` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`query_payload_id` text,
	`trace_payload_id` text,
	`candidate_count` integer,
	`selected_count` integer,
	`returned_count` integer,
	`retrieval_availability` text,
	`retrieval_reason_codes` text NOT NULL,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`gap_id`) REFERENCES `knowledge_gap_candidates`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`query_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`trace_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_gap_source_bindings_observation` ON `knowledge_gap_source_bindings` (`actor`,`trace_id`,`retrieval_run_id`,`event_sequence`,`facet_ref`,`basis`) WHERE "knowledge_gap_source_bindings"."availability"='available';--> statement-breakpoint
CREATE INDEX `knowledge_gap_source_bindings_gap` ON `knowledge_gap_source_bindings` (`gap_id`);--> statement-breakpoint
CREATE INDEX `knowledge_gap_source_bindings_trace` ON `knowledge_gap_source_bindings` (`trace_id`);--> statement-breakpoint
CREATE INDEX `knowledge_gap_source_bindings_query_payload` ON `knowledge_gap_source_bindings` (`query_payload_id`);--> statement-breakpoint
CREATE INDEX `knowledge_gap_source_bindings_trace_payload` ON `knowledge_gap_source_bindings` (`trace_payload_id`);--> statement-breakpoint
CREATE TABLE `knowledge_gap_status_confirmations` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`preview_id` text NOT NULL,
	`gap_id` text NOT NULL,
	`actor` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`from_version` integer NOT NULL,
	`to_version` integer NOT NULL,
	`from_status` text NOT NULL,
	`to_status` text NOT NULL,
	`safe_audit_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`preview_id`) REFERENCES `change_previews`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`gap_id`) REFERENCES `knowledge_gap_candidates`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`safe_audit_id`) REFERENCES `safe_audit_payloads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_gap_status_confirmations_id_unique` ON `knowledge_gap_status_confirmations` (`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_gap_status_confirmations_preview_id_unique` ON `knowledge_gap_status_confirmations` (`preview_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_gap_status_confirmations_key` ON `knowledge_gap_status_confirmations` (`actor`,`idempotency_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_gap_status_confirmations_version` ON `knowledge_gap_status_confirmations` (`gap_id`,`to_version`);--> statement-breakpoint
CREATE INDEX `knowledge_gap_status_confirmations_actor_sequence` ON `knowledge_gap_status_confirmations` (`actor`,`sequence`);--> statement-breakpoint
CREATE TABLE `knowledge_gap_status_preview_bindings` (
	`id` text PRIMARY KEY NOT NULL,
	`gap_id` text NOT NULL,
	`actor` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`id`) REFERENCES `change_previews`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`gap_id`) REFERENCES `knowledge_gap_candidates`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `knowledge_gap_status_preview_bindings_gap` ON `knowledge_gap_status_preview_bindings` (`gap_id`);--> statement-breakpoint
ALTER TABLE `knowledge_gap_candidates` ADD `actor` text;--> statement-breakpoint
ALTER TABLE `knowledge_gap_candidates` ADD `version` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `knowledge_gap_candidates_actor_created` ON `knowledge_gap_candidates` (`actor`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `knowledge_gap_candidates_actor_status_created` ON `knowledge_gap_candidates` (`actor`,`review_status`,`created_at`,`id`);--> statement-breakpoint
CREATE TRIGGER knowledge_gap_candidates_owned_insert BEFORE INSERT ON knowledge_gap_candidates
WHEN NEW.actor IS NOT NULL AND (length(NEW.actor) NOT BETWEEN 1 AND 128 OR NEW.version<>0
 OR NEW.review_status<>'unreviewed' OR NEW.availability<>'available' OR NEW.topic_payload_id IS NOT NULL
 OR NEW.payload_scope_key IS NOT json_array('artifact','knowledge_gap_candidate:'||NEW.id,'knowledge-gap-v1')
 OR NEW.evidence_coverage<>'{"fieldCoverage":"unknown","basis":"retained-query-observation-v1"}'
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR CASE WHEN json_valid(NEW.authorized_query_refs) THEN json_type(NEW.authorized_query_refs)<>'array'
 OR json_array_length(NEW.authorized_query_refs) NOT BETWEEN 1 AND 50
 OR EXISTS(SELECT 1 FROM json_each(NEW.authorized_query_refs) WHERE type<>'text' OR length(value)<>36)
 OR (SELECT count(DISTINCT value) FROM json_each(NEW.authorized_query_refs))<>json_array_length(NEW.authorized_query_refs) ELSE 1 END)
BEGIN SELECT RAISE(ABORT,'GAP_CANDIDATE_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_candidates_owned_immutable BEFORE UPDATE ON knowledge_gap_candidates
WHEN NEW.actor IS NOT OLD.actor OR (OLD.actor IS NOT NULL AND (
 NEW.id IS NOT OLD.id OR NEW.authorized_query_refs IS NOT OLD.authorized_query_refs
 OR NEW.evidence_coverage IS NOT OLD.evidence_coverage OR NEW.created_at IS NOT OLD.created_at
 OR NEW.topic_payload_id IS NOT NULL OR NEW.availability NOT IN ('available','unavailable')
 OR (OLD.availability='unavailable' AND NEW.availability<>'unavailable')
 OR ((NEW.version IS NOT OLD.version OR NEW.review_status IS NOT OLD.review_status) AND
 (OLD.availability<>'available' OR NEW.version<>OLD.version+1 OR NOT EXISTS(
 SELECT 1 FROM knowledge_gap_status_confirmations c WHERE c.gap_id=OLD.id AND c.actor=OLD.actor
 AND c.from_version=OLD.version AND c.to_version=NEW.version AND c.from_status=OLD.review_status AND c.to_status=NEW.review_status)))))
BEGIN SELECT RAISE(ABORT,'GAP_IDENTITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_candidates_owned_retain_identity BEFORE DELETE ON knowledge_gap_candidates WHEN OLD.actor IS NOT NULL
BEGIN SELECT RAISE(ABORT,'GAP_IDENTITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_source_bindings_values BEFORE INSERT ON knowledge_gap_source_bindings
WHEN NEW.availability<>'available' OR NEW.query_payload_id IS NULL OR NEW.trace_payload_id IS NULL
 OR NEW.basis NOT IN ('facet_unmatched','facet_budget_exhausted','retrieval_zero')
 OR typeof(NEW.event_sequence)<>'integer' OR NEW.event_sequence<0 OR NEW.event_sequence>9007199254740991
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR (NEW.candidate_count IS NOT NULL AND (typeof(NEW.candidate_count)<>'integer' OR NEW.candidate_count<0 OR NEW.candidate_count>9007199254740991))
 OR (NEW.selected_count IS NOT NULL AND (typeof(NEW.selected_count)<>'integer' OR NEW.selected_count<0 OR NEW.selected_count>9007199254740991))
 OR (NEW.returned_count IS NOT NULL AND (typeof(NEW.returned_count)<>'integer' OR NEW.returned_count<0 OR NEW.returned_count>9007199254740991))
 OR NEW.retrieval_availability NOT IN ('empty_domain','ready','partial','not_ready','skipped')
 OR CASE WHEN json_valid(NEW.retrieval_reason_codes) THEN json_type(NEW.retrieval_reason_codes)<>'array'
 OR EXISTS(SELECT 1 FROM json_each(NEW.retrieval_reason_codes) WHERE type<>'text' OR length(value) NOT BETWEEN 1 AND 128 OR value GLOB '*[^A-Z0-9_]*' OR substr(value,1,1) NOT GLOB '[A-Z]') ELSE 1 END
 OR NOT EXISTS(SELECT 1 FROM knowledge_gap_candidates g, json_each(g.authorized_query_refs) q
 WHERE g.id=NEW.gap_id AND g.actor=NEW.actor AND g.availability='available' AND g.version=0 AND q.value=NEW.trace_id)
 OR NOT EXISTS(SELECT 1 FROM rag_runs r JOIN derived_payloads d ON d.id=r.trace_payload_id
 WHERE r.id=NEW.trace_id AND r.availability='available' AND r.query_payload_id=NEW.query_payload_id
 AND r.trace_payload_id=NEW.trace_payload_id AND r.payload_scope_key=NEW.payload_scope_key
 AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) THEN
 json_extract(CAST(d.bytes AS TEXT),'$.queryPlan.id')=NEW.query_plan_id
 AND EXISTS(SELECT 1 FROM json_each(CAST(d.bytes AS TEXT),'$.retrieval') e
 WHERE json_extract(e.value,'$.runId')=NEW.retrieval_run_id AND json_extract(e.value,'$.sequence')=NEW.event_sequence
 AND json_extract(e.value,'$.requestId')=json_extract(CAST(d.bytes AS TEXT),'$.requestId')
 AND json_extract(e.value,'$.status') IN ('completed','partial')
 AND ((NEW.basis='retrieval_zero' AND NEW.facet_ref='' AND NEW.returned_count=0
 AND NEW.candidate_count IS NULL AND NEW.selected_count IS NULL
 AND json_extract(e.value,'$.stage')='finish' AND json_extract(e.value,'$.data.returnedCount')=0)
 OR (NEW.basis IN ('facet_unmatched','facet_budget_exhausted') AND json_extract(e.value,'$.stage')='selection'
 AND EXISTS(SELECT 1 FROM json_each(CAST(d.bytes AS TEXT),'$.queryPlan.facets') f WHERE json_extract(f.value,'$.id')=NEW.facet_ref)
 AND EXISTS(SELECT 1 FROM json_each(e.value,'$.data.facets') f WHERE json_extract(f.value,'$.id')=NEW.facet_ref
 AND json_extract(f.value,'$.state')=CASE NEW.basis WHEN 'facet_unmatched' THEN 'unmatched' ELSE 'budget_exhausted' END
 AND json_extract(f.value,'$.candidateCount') IS NEW.candidate_count AND json_extract(f.value,'$.selectedCount') IS NEW.selected_count)))) ELSE 0 END)
BEGIN SELECT RAISE(ABORT,'GAP_SOURCE_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_source_bindings_payload_scope_immutable BEFORE UPDATE ON knowledge_gap_source_bindings
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_source_bindings_payload_owner_insert BEFORE INSERT ON knowledge_gap_source_bindings
WHEN NEW.payload_scope_key IS NOT (SELECT payload_scope_key FROM rag_runs WHERE id=NEW.trace_id)
 OR EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id IN (NEW.query_payload_id,NEW.trace_payload_id)
 AND (p.scope_key IS NOT NEW.payload_scope_key OR rag_sha256(p.bytes)<>p.content_hash))
 OR (NEW.query_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.query_payload_id))
 OR (NEW.trace_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.trace_payload_id))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_source_bindings_payload_owner_update BEFORE UPDATE ON knowledge_gap_source_bindings
WHEN EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id IN (NEW.query_payload_id,NEW.trace_payload_id)
 AND (p.scope_key IS NOT NEW.payload_scope_key OR rag_sha256(p.bytes)<>p.content_hash))
 OR (NEW.query_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.query_payload_id))
 OR (NEW.trace_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.trace_payload_id))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_source_bindings_immutable BEFORE UPDATE ON knowledge_gap_source_bindings
WHEN NEW.id IS NOT OLD.id OR NEW.gap_id IS NOT OLD.gap_id OR NEW.actor IS NOT OLD.actor OR NEW.trace_id IS NOT OLD.trace_id
 OR NEW.query_plan_id IS NOT OLD.query_plan_id OR NEW.retrieval_run_id IS NOT OLD.retrieval_run_id
 OR NEW.event_sequence IS NOT OLD.event_sequence OR NEW.facet_ref IS NOT OLD.facet_ref OR NEW.basis IS NOT OLD.basis
 OR NEW.candidate_count IS NOT OLD.candidate_count OR NEW.selected_count IS NOT OLD.selected_count
 OR NEW.returned_count IS NOT OLD.returned_count OR NEW.retrieval_availability IS NOT OLD.retrieval_availability
 OR NEW.retrieval_reason_codes IS NOT OLD.retrieval_reason_codes OR NEW.created_at IS NOT OLD.created_at
 OR (NEW.query_payload_id IS NOT NULL AND NEW.query_payload_id IS NOT OLD.query_payload_id)
 OR (NEW.trace_payload_id IS NOT NULL AND NEW.trace_payload_id IS NOT OLD.trace_payload_id)
 OR NEW.availability NOT IN ('available','unavailable') OR (OLD.availability='unavailable' AND NEW.availability<>'unavailable')
BEGIN SELECT RAISE(ABORT,'GAP_SOURCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_source_bindings_retain_identity BEFORE DELETE ON knowledge_gap_source_bindings
BEGIN SELECT RAISE(ABORT,'GAP_SOURCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_source_bindings_retire AFTER UPDATE ON knowledge_gap_source_bindings
WHEN NEW.availability='unavailable' OR NEW.query_payload_id IS NULL OR NEW.trace_payload_id IS NULL
BEGIN UPDATE knowledge_gap_candidates SET availability='unavailable' WHERE id=NEW.gap_id AND availability<>'unavailable'; END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_candidates_detach AFTER UPDATE ON knowledge_gap_candidates
WHEN NEW.actor IS NOT NULL AND NEW.availability='unavailable'
BEGIN
 UPDATE knowledge_gap_source_bindings SET availability='unavailable',query_payload_id=NULL,trace_payload_id=NULL
 WHERE gap_id=NEW.id AND (availability<>'unavailable' OR query_payload_id IS NOT NULL OR trace_payload_id IS NOT NULL);
 UPDATE change_previews SET impact_payload_id=NULL,availability='unavailable'
 WHERE id IN (SELECT id FROM knowledge_gap_status_preview_bindings WHERE gap_id=NEW.id);
 DELETE FROM derived_payloads WHERE scope_key IN (SELECT p.payload_scope_key FROM change_previews p
 JOIN knowledge_gap_status_preview_bindings b ON b.id=p.id WHERE b.gap_id=NEW.id);
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_parent_payload_deleted AFTER DELETE ON derived_payloads
BEGIN
 UPDATE knowledge_gap_source_bindings SET availability='unavailable',query_payload_id=NULL,trace_payload_id=NULL
 WHERE query_payload_id=OLD.id OR trace_payload_id=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_parent_run_changed AFTER UPDATE ON rag_runs
WHEN NEW.query_payload_id IS NOT OLD.query_payload_id OR NEW.trace_payload_id IS NOT OLD.trace_payload_id
 OR NEW.trace_hash IS NOT OLD.trace_hash OR NEW.retention IS NOT OLD.retention OR NEW.availability IS NOT OLD.availability
BEGIN
 UPDATE knowledge_gap_source_bindings SET availability='unavailable',query_payload_id=NULL,trace_payload_id=NULL
 WHERE trace_id=OLD.id AND (availability<>'unavailable' OR query_payload_id IS NOT NULL OR trace_payload_id IS NOT NULL);
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_parent_run_deleted AFTER DELETE ON rag_runs
BEGIN
 UPDATE knowledge_gap_source_bindings SET availability='unavailable',query_payload_id=NULL,trace_payload_id=NULL
 WHERE trace_id=OLD.id AND (availability<>'unavailable' OR query_payload_id IS NOT NULL OR trace_payload_id IS NOT NULL);
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_status_preview_bindings_insert BEFORE INSERT ON knowledge_gap_status_preview_bindings
WHEN NOT EXISTS(SELECT 1 FROM knowledge_gap_candidates g JOIN change_previews p ON p.id=NEW.id
 JOIN derived_payloads d ON d.id=p.impact_payload_id
 WHERE g.id=NEW.gap_id AND g.actor=NEW.actor AND g.availability='available' AND p.action='gap_status'
 AND p.availability='available' AND p.consumed_at IS NULL
 AND p.payload_scope_key=json_array('artifact','change_preview:'||p.id,'knowledge-gap-status-preview-v1')
 AND d.scope_key=p.payload_scope_key AND d.content_hash=p.content_hash AND rag_sha256(d.bytes)=d.content_hash
 AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) THEN json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor
 AND json_extract(CAST(d.bytes AS TEXT),'$.action.gapId')=NEW.gap_id
 AND json_extract(CAST(d.bytes AS TEXT),'$.action.expectedVersion')=g.version ELSE 0 END)
BEGIN SELECT RAISE(ABORT,'GAP_PREVIEW_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_status_preview_bindings_immutable BEFORE UPDATE ON knowledge_gap_status_preview_bindings
BEGIN SELECT RAISE(ABORT,'GAP_PREVIEW_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_status_preview_bindings_retain_identity BEFORE DELETE ON knowledge_gap_status_preview_bindings
BEGIN SELECT RAISE(ABORT,'GAP_PREVIEW_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_status_confirmations_insert BEFORE INSERT ON knowledge_gap_status_confirmations
WHEN NEW.to_version<>NEW.from_version+1 OR NEW.to_status NOT IN ('confirmed','dismissed','resolved','deferred')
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
BEGIN SELECT RAISE(ABORT,'GAP_CONFIRMATION_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_status_confirmations_immutable BEFORE UPDATE ON knowledge_gap_status_confirmations
BEGIN SELECT RAISE(ABORT,'GAP_CONFIRMATION_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_gap_status_confirmations_retain_identity BEFORE DELETE ON knowledge_gap_status_confirmations
BEGIN SELECT RAISE(ABORT,'GAP_CONFIRMATION_IMMUTABLE'); END;

--> statement-breakpoint
CREATE TRIGGER similarity_group_bindings_payload_scope_immutable BEFORE UPDATE ON similarity_group_bindings WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_group_bindings_payload_owner_insert BEFORE INSERT ON similarity_group_bindings WHEN NEW.payload_scope_key IS NOT json_array('artifact','similarity_group:'||NEW.id,'similarity-group-v1') OR (NEW.definition_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.definition_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_group_bindings_payload_owner_update BEFORE UPDATE ON similarity_group_bindings WHEN NEW.payload_scope_key IS NOT json_array('artifact','similarity_group:'||NEW.id,'similarity-group-v1') OR (NEW.definition_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.definition_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_review_events_payload_scope_immutable BEFORE UPDATE ON similarity_review_events WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_review_events_payload_owner_insert BEFORE INSERT ON similarity_review_events WHEN NEW.payload_scope_key IS NOT (SELECT b.payload_scope_key FROM similarity_group_bindings b WHERE b.id=NEW.group_id) OR (NEW.state_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.state_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_review_events_payload_owner_update BEFORE UPDATE ON similarity_review_events WHEN NEW.payload_scope_key IS NOT (SELECT b.payload_scope_key FROM similarity_group_bindings b WHERE b.id=NEW.group_id) OR (NEW.state_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.state_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
