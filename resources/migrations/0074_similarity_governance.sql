CREATE TABLE `similarity_governance_confirmations` (
	`id` text PRIMARY KEY NOT NULL,
	`preview_id` text NOT NULL,
	`actor` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`request_hash` text NOT NULL,
	`receipt` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`preview_id`) REFERENCES `change_previews`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `similarity_governance_confirmations_preview_id_unique` ON `similarity_governance_confirmations` (`preview_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `similarity_governance_confirmations_key` ON `similarity_governance_confirmations` (`actor`,`idempotency_key`);--> statement-breakpoint
CREATE TABLE `similarity_group_bindings` (
	`id` text PRIMARY KEY NOT NULL,
	`actor` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`definition_payload_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`id`) REFERENCES `similarity_groups`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`definition_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `similarity_group_members` (
	`id` text PRIMARY KEY NOT NULL,
	`group_id` text NOT NULL,
	`root_type` text NOT NULL,
	`root_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`chunk_id` text NOT NULL,
	`unit_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`group_id`) REFERENCES `similarity_groups`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chunk_id`) REFERENCES `retrieval_chunk_revisions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `similarity_group_members_selection` ON `similarity_group_members` (`group_id`,`revision_id`,`chunk_id`);--> statement-breakpoint
CREATE INDEX `similarity_group_members_root` ON `similarity_group_members` (`root_type`,`root_id`,`group_id`);--> statement-breakpoint
CREATE TABLE `similarity_review_events` (
	`id` text PRIMARY KEY NOT NULL,
	`group_id` text NOT NULL,
	`version` integer NOT NULL,
	`kind` text NOT NULL,
	`actor` text NOT NULL,
	`undo_of` text,
	`preview_id` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`state_payload_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`group_id`) REFERENCES `similarity_group_bindings`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`undo_of`) REFERENCES `similarity_review_events`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`preview_id`) REFERENCES `change_previews`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`state_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `similarity_review_events_preview_id_unique` ON `similarity_review_events` (`preview_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `similarity_review_events_version` ON `similarity_review_events` (`group_id`,`version`);
--> statement-breakpoint
CREATE TRIGGER similarity_members_values BEFORE INSERT ON similarity_group_members
WHEN EXISTS(SELECT 1 FROM similarity_group_members WHERE id=NEW.id)
 OR EXISTS(SELECT 1 FROM similarity_group_bindings WHERE id=NEW.group_id)
 OR NOT EXISTS(SELECT 1 FROM representation_revisions r JOIN retrieval_chunk_revisions c ON c.revision_id=r.id
 WHERE r.id=NEW.revision_id AND r.root_type=NEW.root_type AND r.root_id=NEW.root_id AND c.id=NEW.chunk_id AND c.logical_unit_id=NEW.unit_id
 AND r.availability='available' AND c.availability='available' AND c.body_payload_id IS NOT NULL)
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
BEGIN SELECT RAISE(ABORT,'SIMILARITY_MEMBER_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_bindings_values BEFORE INSERT ON similarity_group_bindings
WHEN EXISTS(SELECT 1 FROM similarity_group_bindings WHERE id=NEW.id)
 OR length(NEW.actor)=0 OR length(NEW.actor)>128 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR NEW.availability<>'available' OR NEW.definition_payload_id IS NULL
 OR NEW.payload_scope_key IS NOT json_array('artifact','similarity_group:'||NEW.id,'similarity-group-v1')
 OR NOT EXISTS(SELECT 1 FROM derived_payloads d JOIN similarity_groups g ON g.id=NEW.id
 WHERE d.id=NEW.definition_payload_id AND d.scope_key=NEW.payload_scope_key AND rag_sha256(d.bytes)=d.content_hash
 AND g.member_refs='[]' AND g.time_condition='{}' AND g.human_decision='unreviewed' AND g.similarity IS NULL AND g.created_at=NEW.created_at
 AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) THEN
 json_extract(CAST(d.bytes AS TEXT),'$.schemaVersion')='similarity-group-v1'
 AND json_extract(CAST(d.bytes AS TEXT),'$.id')=NEW.id AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor
 AND json_extract(CAST(d.bytes AS TEXT),'$.kind')=g.type
 AND json_array_length(CAST(d.bytes AS TEXT),'$.members') BETWEEN 2 AND 100
 AND json_array_length(CAST(d.bytes AS TEXT),'$.members')=(SELECT count(*) FROM similarity_group_members WHERE group_id=NEW.id)
 AND NOT EXISTS(SELECT 1 FROM json_each(CAST(d.bytes AS TEXT),'$.members') m WHERE NOT EXISTS(SELECT 1 FROM similarity_group_members s
 WHERE s.group_id=NEW.id AND s.id=json_extract(m.value,'$.id') AND s.revision_id=json_extract(m.value,'$.unit.selection.revisionId')
 AND s.chunk_id=json_extract(m.value,'$.unit.selection.chunkId') AND s.root_type=json_extract(m.value,'$.unit.selection.ref.entityType')
 AND s.root_id=json_extract(m.value,'$.unit.selection.ref.entityId') AND s.unit_id=json_extract(m.value,'$.unit.unitId')
 AND EXISTS(SELECT 1 FROM retrieval_chunk_revisions c WHERE c.id=s.chunk_id AND c.content_hash=json_extract(m.value,'$.textHash') AND c.payload_scope_key=json_extract(m.value,'$.scopeKey'))))
 AND (SELECT count(DISTINCT json_extract(m.value,'$.id')) FROM json_each(CAST(d.bytes AS TEXT),'$.members') m)=json_array_length(CAST(d.bytes AS TEXT),'$.members')
 AND EXISTS(SELECT 1 FROM change_previews p JOIN derived_payloads f ON f.id=p.impact_payload_id, json_each(CAST(f.bytes AS TEXT),'$.definitions') v
 WHERE p.id=json_extract(CAST(d.bytes AS TEXT),'$.previewId') AND p.action='similarity_review' AND p.consumed_at=NEW.created_at
 AND p.expires_at>NEW.created_at AND p.availability='available' AND f.scope_key=p.payload_scope_key AND f.content_hash=p.content_hash AND rag_sha256(f.bytes)=f.content_hash
 AND json_extract(CAST(f.bytes AS TEXT),'$.actor')=NEW.actor AND json_extract(CAST(f.bytes AS TEXT),'$.action.action')='create_groups'
 AND json(v.value)=json(CAST(d.bytes AS TEXT))) ELSE 0 END)
BEGIN SELECT RAISE(ABORT,'SIMILARITY_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_events_values BEFORE INSERT ON similarity_review_events
WHEN EXISTS(SELECT 1 FROM similarity_review_events WHERE id=NEW.id OR preview_id=NEW.preview_id)
 OR typeof(NEW.version)<>'integer' OR NEW.version<1 OR NEW.version>9007199254740991
 OR NEW.version<>(SELECT coalesce(max(version),0)+1 FROM similarity_review_events WHERE group_id=NEW.group_id)
 OR NEW.kind NOT IN ('review','undo') OR (NEW.kind='review' AND NEW.undo_of IS NOT NULL)
 OR (NEW.kind='undo' AND NOT EXISTS(SELECT 1 FROM similarity_review_events e WHERE e.id=NEW.undo_of AND e.group_id=NEW.group_id
 AND e.version=NEW.version-1 AND e.kind='review' AND e.availability='available' AND e.state_payload_id IS NOT NULL))
 OR length(NEW.actor)=0 OR length(NEW.actor)>128 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR NEW.availability<>'available' OR NEW.state_payload_id IS NULL
 OR NOT EXISTS(SELECT 1 FROM similarity_group_bindings b JOIN derived_payloads d ON d.id=NEW.state_payload_id
 JOIN change_previews p ON p.id=NEW.preview_id JOIN derived_payloads f ON f.id=p.impact_payload_id
 WHERE b.id=NEW.group_id AND b.actor=NEW.actor AND b.availability='available' AND b.definition_payload_id IS NOT NULL
 AND b.payload_scope_key=NEW.payload_scope_key AND d.scope_key=NEW.payload_scope_key AND d.content_hash=rag_sha256(d.bytes)
 AND p.action='similarity_review' AND p.consumed_at=NEW.created_at AND p.expires_at>NEW.created_at AND p.availability='available'
 AND f.scope_key=p.payload_scope_key AND f.content_hash=p.content_hash AND rag_sha256(f.bytes)=f.content_hash
 AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) AND json_valid(CAST(f.bytes AS TEXT)) THEN
 json_extract(CAST(d.bytes AS TEXT),'$.schemaVersion')='similarity-review-event-v1'
 AND json_extract(CAST(d.bytes AS TEXT),'$.id')=NEW.id AND json_extract(CAST(d.bytes AS TEXT),'$.groupId')=NEW.group_id
 AND json_extract(CAST(d.bytes AS TEXT),'$.kind')=NEW.kind AND json_extract(CAST(d.bytes AS TEXT),'$.version')=NEW.version
 AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor AND json_extract(CAST(d.bytes AS TEXT),'$.undoOf') IS NEW.undo_of
 AND json_extract(CAST(d.bytes AS TEXT),'$.createdAt')=NEW.created_at
 AND json_extract(CAST(f.bytes AS TEXT),'$.actor')=NEW.actor AND json_extract(CAST(f.bytes AS TEXT),'$.preview.groupId')=NEW.group_id
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.expectedVersion')=NEW.version-1
 AND json_extract(CAST(f.bytes AS TEXT),'$.eventId')=NEW.id
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.action')=CASE NEW.kind WHEN 'review' THEN 'review_group' ELSE 'undo_review' END
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.after')=json_extract(CAST(d.bytes AS TEXT),'$.review')
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.before')=json_extract(CAST(d.bytes AS TEXT),'$.before')
 AND (NEW.kind<>'undo' OR EXISTS(SELECT 1 FROM similarity_review_events e JOIN derived_payloads x ON x.id=e.state_payload_id
 WHERE e.id=NEW.undo_of AND x.scope_key=NEW.payload_scope_key AND rag_sha256(x.bytes)=x.content_hash
 AND json_extract(CAST(x.bytes AS TEXT),'$.before')=json_extract(CAST(d.bytes AS TEXT),'$.review')))
 ELSE 0 END)
BEGIN SELECT RAISE(ABORT,'SIMILARITY_EVENT_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_confirmations_values BEFORE INSERT ON similarity_governance_confirmations
WHEN EXISTS(SELECT 1 FROM similarity_governance_confirmations WHERE id=NEW.id OR preview_id=NEW.preview_id OR (actor=NEW.actor AND idempotency_key=NEW.idempotency_key))
 OR length(NEW.idempotency_key)<16 OR length(NEW.idempotency_key)>128 OR length(NEW.request_hash)<>64 OR NEW.request_hash GLOB '*[^0-9a-f]*'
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
BEGIN SELECT RAISE(ABORT,'SIMILARITY_CONFIRMATION_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_group_bindings_immutable BEFORE UPDATE ON similarity_group_bindings
WHEN NEW.id IS NOT OLD.id OR NEW.actor IS NOT OLD.actor OR NEW.payload_scope_key IS NOT OLD.payload_scope_key OR NEW.created_at IS NOT OLD.created_at OR (NEW.definition_payload_id IS NOT NULL AND NEW.definition_payload_id IS NOT OLD.definition_payload_id) OR NEW.availability NOT IN ('available','unavailable') OR (OLD.availability='unavailable' AND NEW.availability<>'unavailable') OR (NEW.definition_payload_id IS NULL AND NEW.availability<>'unavailable')
BEGIN SELECT RAISE(ABORT,'SIMILARITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_group_bindings_retain_identity BEFORE DELETE ON similarity_group_bindings
BEGIN SELECT RAISE(ABORT,'SIMILARITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_group_bindings_detach AFTER UPDATE ON similarity_group_bindings
WHEN NEW.availability='unavailable' AND NEW.definition_payload_id IS NOT NULL
BEGIN UPDATE similarity_group_bindings SET definition_payload_id=NULL WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER similarity_review_events_immutable BEFORE UPDATE ON similarity_review_events
WHEN NEW.id IS NOT OLD.id OR NEW.actor IS NOT OLD.actor OR NEW.payload_scope_key IS NOT OLD.payload_scope_key OR NEW.created_at IS NOT OLD.created_at OR NEW.group_id IS NOT OLD.group_id OR NEW.version IS NOT OLD.version OR NEW.kind IS NOT OLD.kind OR NEW.undo_of IS NOT OLD.undo_of OR NEW.preview_id IS NOT OLD.preview_id OR (NEW.state_payload_id IS NOT NULL AND NEW.state_payload_id IS NOT OLD.state_payload_id) OR NEW.availability NOT IN ('available','unavailable') OR (OLD.availability='unavailable' AND NEW.availability<>'unavailable') OR (NEW.state_payload_id IS NULL AND NEW.availability<>'unavailable')
BEGIN SELECT RAISE(ABORT,'SIMILARITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_review_events_retain_identity BEFORE DELETE ON similarity_review_events
BEGIN SELECT RAISE(ABORT,'SIMILARITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_review_events_detach AFTER UPDATE ON similarity_review_events
WHEN NEW.availability='unavailable' AND NEW.state_payload_id IS NOT NULL
BEGIN UPDATE similarity_review_events SET state_payload_id=NULL WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER similarity_group_members_immutable BEFORE UPDATE ON similarity_group_members
BEGIN SELECT RAISE(ABORT,'SIMILARITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_group_members_retain_identity BEFORE DELETE ON similarity_group_members
BEGIN SELECT RAISE(ABORT,'SIMILARITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_governance_confirmations_immutable BEFORE UPDATE ON similarity_governance_confirmations
BEGIN SELECT RAISE(ABORT,'SIMILARITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_governance_confirmations_retain_identity BEFORE DELETE ON similarity_governance_confirmations
BEGIN SELECT RAISE(ABORT,'SIMILARITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER similarity_typed_decision_immutable BEFORE UPDATE ON similarity_groups
WHEN EXISTS(SELECT 1 FROM similarity_group_bindings WHERE id=OLD.id) AND NEW.human_decision IS NOT OLD.human_decision
BEGIN SELECT RAISE(ABORT,'SIMILARITY_IMMUTABLE'); END;

--> statement-breakpoint
DROP TRIGGER payload_scope_shape;
--> statement-breakpoint
CREATE TRIGGER payload_scope_shape BEFORE INSERT ON derived_payloads WHEN typeof(NEW.bytes)!='blob' OR CASE WHEN json_valid(NEW.scope_key) THEN
 json_type(NEW.scope_key)!='array' OR json_array_length(NEW.scope_key)!=3
 OR json_type(NEW.scope_key,'$[0]')!='text' OR json_type(NEW.scope_key,'$[1]')!='text' OR json_type(NEW.scope_key,'$[2]')!='text'
 OR json_extract(NEW.scope_key,'$[0]') NOT IN ('note','source','run','dataset_version','artifact')
 OR length(json_extract(NEW.scope_key,'$[1]'))=0 OR length(json_extract(NEW.scope_key,'$[2]'))=0
 OR (json_extract(NEW.scope_key,'$[0]')='artifact' AND NOT (json_extract(NEW.scope_key,'$[1]') GLOB 'answer_feedback:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'web_evidence:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'change_preview:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'index_publication:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'index_candidate_decision:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'claim_review:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'conflict_group:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'similarity_group:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'knowledge_gap_candidate:?*')) ELSE 1 END BEGIN SELECT RAISE(ABORT,'PAYLOAD_SCOPE_INVALID'); END;
