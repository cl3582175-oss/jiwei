CREATE TABLE `conflict_governance_events` (
	`id` text PRIMARY KEY NOT NULL,
	`group_id` text NOT NULL,
	`version` integer NOT NULL,
	`semantic_version` integer NOT NULL,
	`actor` text NOT NULL,
	`preview_id` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`request_hash` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`data_payload_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`group_id`) REFERENCES `semantic_review_bindings`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`preview_id`) REFERENCES `change_previews`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`data_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conflict_governance_events_preview_id_unique` ON `conflict_governance_events` (`preview_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `conflict_governance_events_version` ON `conflict_governance_events` (`group_id`,`version`);--> statement-breakpoint
CREATE UNIQUE INDEX `conflict_governance_events_key` ON `conflict_governance_events` (`actor`,`idempotency_key`);--> statement-breakpoint
CREATE TABLE `governance_preview_bindings` (
	`preview_id` text PRIMARY KEY NOT NULL,
	`actor` text NOT NULL,
	`kind` text NOT NULL,
	`domain_hash` text NOT NULL,
	`action_hash` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`action_payload_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`preview_id`) REFERENCES `change_previews`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`action_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TRIGGER governance_preview_bindings_values BEFORE INSERT ON governance_preview_bindings
WHEN EXISTS(SELECT 1 FROM governance_preview_bindings WHERE preview_id=NEW.preview_id)
 OR NEW.kind NOT IN ('similarity_mark','preferred_source','history_restore')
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
BEGIN SELECT RAISE(ABORT,'GOVERNANCE_FACADE_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER conflict_governance_events_values BEFORE INSERT ON conflict_governance_events
WHEN EXISTS(SELECT 1 FROM conflict_governance_events WHERE id=NEW.id OR preview_id=NEW.preview_id OR (actor=NEW.actor AND idempotency_key=NEW.idempotency_key))
 OR length(NEW.actor) NOT BETWEEN 1 AND 128 OR length(NEW.idempotency_key) NOT BETWEEN 16 AND 128
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at NOT BETWEEN 0 AND 9007199254740991
 OR typeof(NEW.version)<>'integer' OR NEW.version NOT BETWEEN 1 AND 9007199254740991
 OR NEW.version<>(SELECT coalesce(max(version),0)+1 FROM conflict_governance_events WHERE group_id=NEW.group_id)
 OR typeof(NEW.semantic_version)<>'integer' OR NEW.semantic_version NOT BETWEEN 0 AND 9007199254740991
 OR NEW.semantic_version<>(SELECT coalesce(max(version),0) FROM semantic_review_events WHERE binding_id=NEW.group_id)
 OR NEW.availability<>'available' OR NEW.data_payload_id IS NULL
 OR length(NEW.request_hash)<>64 OR NEW.request_hash GLOB '*[^0-9a-f]*'
 OR NOT EXISTS(SELECT 1 FROM semantic_review_bindings b JOIN derived_payloads d ON d.id=NEW.data_payload_id
 JOIN change_previews p ON p.id=NEW.preview_id JOIN derived_payloads f ON f.id=p.impact_payload_id
 WHERE b.id=NEW.group_id AND b.conflict_group_id=NEW.group_id AND b.actor=NEW.actor
 AND b.availability='available' AND b.binding_payload_id IS NOT NULL
 AND b.payload_scope_key=NEW.payload_scope_key AND d.scope_key=NEW.payload_scope_key AND d.content_hash=rag_sha256(d.bytes)
 AND p.action='conflict_review' AND p.availability='available' AND p.consumed_at=NEW.created_at AND p.expires_at>NEW.created_at
 AND p.content_hash=NEW.request_hash AND f.scope_key=p.payload_scope_key AND f.content_hash=p.content_hash AND f.content_hash=rag_sha256(f.bytes)
 AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) AND json_valid(CAST(f.bytes AS TEXT)) THEN
 json_extract(CAST(d.bytes AS TEXT),'$.schemaVersion')='conflict-governance-event-v1'
 AND json_extract(CAST(d.bytes AS TEXT),'$.id')=NEW.id
 AND json_extract(CAST(d.bytes AS TEXT),'$.groupId')=NEW.group_id
 AND json_extract(CAST(d.bytes AS TEXT),'$.version')=NEW.version
 AND json_extract(CAST(d.bytes AS TEXT),'$.semanticVersion')=NEW.semantic_version
 AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor
 AND json_extract(CAST(d.bytes AS TEXT),'$.createdAt')=NEW.created_at
 AND json_extract(CAST(d.bytes AS TEXT),'$.conclusion') IN ('confirmed','conditional','dismissed','deferred')
 AND json_extract(CAST(f.bytes AS TEXT),'$.schemaVersion')='conflict-governance-preview-v1'
 AND json_extract(CAST(f.bytes AS TEXT),'$.actor')=NEW.actor
 AND json_extract(CAST(f.bytes AS TEXT),'$.previewToken')=p.id
 AND json_extract(CAST(f.bytes AS TEXT),'$.eventId')=NEW.id
 AND json_extract(CAST(f.bytes AS TEXT),'$.semanticVersion')=NEW.semantic_version
 AND json_extract(CAST(f.bytes AS TEXT),'$.action.type')='conflict_review'
 AND json_extract(CAST(f.bytes AS TEXT),'$.action.groupId')=NEW.group_id
 AND json_extract(CAST(f.bytes AS TEXT),'$.action.expectedVersion')=NEW.version-1
 AND json_extract(CAST(f.bytes AS TEXT),'$.action.conclusion')=json_extract(CAST(d.bytes AS TEXT),'$.conclusion')
 AND json_extract(CAST(f.bytes AS TEXT),'$.action.reason')=json_extract(CAST(d.bytes AS TEXT),'$.reason')
 ELSE 0 END)
BEGIN SELECT RAISE(ABORT,'CONFLICT_GOVERNANCE_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER governance_preview_bindings_immutable BEFORE UPDATE ON governance_preview_bindings
WHEN NEW.preview_id IS NOT OLD.preview_id OR NEW.actor IS NOT OLD.actor OR NEW.kind IS NOT OLD.kind
 OR NEW.domain_hash IS NOT OLD.domain_hash OR NEW.action_hash IS NOT OLD.action_hash OR NEW.payload_scope_key IS NOT OLD.payload_scope_key
 OR NEW.created_at IS NOT OLD.created_at OR (NEW.action_payload_id IS NOT NULL AND NEW.action_payload_id IS NOT OLD.action_payload_id)
 OR NEW.availability NOT IN ('available','unavailable') OR (OLD.availability='unavailable' AND NEW.availability<>'unavailable')
 OR (NEW.action_payload_id IS NULL AND NEW.availability<>'unavailable')
BEGIN SELECT RAISE(ABORT,'GOVERNANCE_FACADE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER governance_preview_bindings_retain_identity BEFORE DELETE ON governance_preview_bindings
BEGIN SELECT RAISE(ABORT,'GOVERNANCE_FACADE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER governance_preview_bindings_detach AFTER UPDATE ON governance_preview_bindings
WHEN NEW.availability='unavailable' AND NEW.action_payload_id IS NOT NULL
BEGIN UPDATE governance_preview_bindings SET action_payload_id=NULL WHERE preview_id=NEW.preview_id; END;
--> statement-breakpoint
CREATE TRIGGER conflict_governance_events_immutable BEFORE UPDATE ON conflict_governance_events
WHEN NEW.id IS NOT OLD.id OR NEW.group_id IS NOT OLD.group_id OR NEW.version IS NOT OLD.version
 OR NEW.semantic_version IS NOT OLD.semantic_version OR NEW.actor IS NOT OLD.actor OR NEW.preview_id IS NOT OLD.preview_id
 OR NEW.idempotency_key IS NOT OLD.idempotency_key OR NEW.request_hash IS NOT OLD.request_hash OR NEW.payload_scope_key IS NOT OLD.payload_scope_key
 OR NEW.created_at IS NOT OLD.created_at OR (NEW.data_payload_id IS NOT NULL AND NEW.data_payload_id IS NOT OLD.data_payload_id)
 OR NEW.availability NOT IN ('available','unavailable') OR (OLD.availability='unavailable' AND NEW.availability<>'unavailable')
 OR (NEW.data_payload_id IS NULL AND NEW.availability<>'unavailable')
BEGIN SELECT RAISE(ABORT,'CONFLICT_GOVERNANCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER conflict_governance_events_retain_identity BEFORE DELETE ON conflict_governance_events
BEGIN SELECT RAISE(ABORT,'CONFLICT_GOVERNANCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER conflict_governance_events_detach AFTER UPDATE ON conflict_governance_events
WHEN NEW.availability='unavailable' AND NEW.data_payload_id IS NOT NULL
BEGIN UPDATE conflict_governance_events SET data_payload_id=NULL WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER governance_preview_bindings_payload_scope_immutable BEFORE UPDATE ON governance_preview_bindings
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER governance_preview_bindings_payload_owner_insert BEFORE INSERT ON governance_preview_bindings
WHEN NEW.payload_scope_key IS NOT (SELECT p.payload_scope_key FROM change_previews p WHERE p.id=NEW.preview_id)
 OR (NEW.action_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.action_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER governance_preview_bindings_payload_owner_update BEFORE UPDATE ON governance_preview_bindings
WHEN NEW.payload_scope_key IS NOT (SELECT p.payload_scope_key FROM change_previews p WHERE p.id=NEW.preview_id)
 OR (NEW.action_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.action_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER conflict_governance_events_payload_scope_immutable BEFORE UPDATE ON conflict_governance_events
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER conflict_governance_events_payload_owner_insert BEFORE INSERT ON conflict_governance_events
WHEN NEW.payload_scope_key IS NOT (SELECT b.payload_scope_key FROM semantic_review_bindings b WHERE b.id=NEW.group_id)
 OR (NEW.data_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.data_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER conflict_governance_events_payload_owner_update BEFORE UPDATE ON conflict_governance_events
WHEN NEW.payload_scope_key IS NOT (SELECT b.payload_scope_key FROM semantic_review_bindings b WHERE b.id=NEW.group_id)
 OR (NEW.data_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.data_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
