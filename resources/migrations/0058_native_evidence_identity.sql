-- Replace the two existing tables atomically; copied rows retain every ID and
-- byte reference. Keep foreign_keys enabled. Referencing triggers are restored below.
PRAGMA defer_foreign_keys=ON;
--> statement-breakpoint
DROP TRIGGER citation_evidence_hash;
--> statement-breakpoint
DROP TRIGGER evidence_bundle_members_retained_owner_insert;
--> statement-breakpoint
DROP TRIGGER citation_bundle_hash;
--> statement-breakpoint
CREATE TABLE `__new_answer_evidence_links` (
	`id` text PRIMARY KEY NOT NULL,
	`payload_scope_key` text,
	`message_id` text NOT NULL,
	`citation_entry_id` text NOT NULL,
	`run_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`revision_id` text,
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
INSERT INTO `__new_answer_evidence_links`("id", "payload_scope_key", "message_id", "citation_entry_id", "run_id", "attempt_id", "revision_id", "chunk_revision_id", "location_payload_id", "text_hash", "coverage_state", "availability", "created_at") SELECT "id", "payload_scope_key", "message_id", "citation_entry_id", "run_id", "attempt_id", "revision_id", "chunk_revision_id", "location_payload_id", "text_hash", "coverage_state", "availability", "created_at" FROM `answer_evidence_links`;--> statement-breakpoint
DROP TABLE `answer_evidence_links`;--> statement-breakpoint
ALTER TABLE `__new_answer_evidence_links` RENAME TO `answer_evidence_links`;--> statement-breakpoint
CREATE TABLE `__new_evidence_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`payload_scope_key` text,
	`vault_id` text NOT NULL,
	`root_type` text NOT NULL,
	`root_id` text NOT NULL,
	`revision_id` text,
	`native_binding` text,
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
INSERT INTO `__new_evidence_snapshots`("id", "payload_scope_key", "vault_id", "root_type", "root_id", "revision_id", "native_binding", "view", "spans", "content_hash", "trust", "provenance", "navigation_target", "body_payload_id", "auxiliary_payload_id", "availability", "created_at") SELECT "id", "payload_scope_key", "vault_id", "root_type", "root_id", "revision_id", NULL, "view", "spans", "content_hash", "trust", "provenance", "navigation_target", "body_payload_id", "auxiliary_payload_id", "availability", "created_at" FROM `evidence_snapshots`;--> statement-breakpoint
DROP TABLE `evidence_snapshots`;--> statement-breakpoint
ALTER TABLE `__new_evidence_snapshots` RENAME TO `evidence_snapshots`;
--> statement-breakpoint
CREATE INDEX evidence_snapshots_revision_id_fk ON evidence_snapshots(revision_id);
--> statement-breakpoint
CREATE INDEX evidence_snapshots_body_payload_id_fk ON evidence_snapshots(body_payload_id);
--> statement-breakpoint
CREATE INDEX evidence_snapshots_auxiliary_payload_id_fk ON evidence_snapshots(auxiliary_payload_id);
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
CREATE INDEX evidence_snapshots_payload_scope_key_idx ON evidence_snapshots(payload_scope_key);
--> statement-breakpoint
CREATE INDEX answer_evidence_links_payload_scope_key_idx ON answer_evidence_links(payload_scope_key);
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_immutable BEFORE UPDATE ON evidence_snapshots WHEN NEW.id IS NOT OLD.id OR NEW.vault_id IS NOT OLD.vault_id OR NEW.root_type IS NOT OLD.root_type OR NEW.root_id IS NOT OLD.root_id OR NEW.revision_id IS NOT OLD.revision_id OR NEW.native_binding IS NOT OLD.native_binding OR NEW.view IS NOT OLD.view OR NEW.spans IS NOT OLD.spans OR NEW.content_hash IS NOT OLD.content_hash OR NEW.trust IS NOT OLD.trust OR NEW.provenance IS NOT OLD.provenance OR NEW.navigation_target IS NOT OLD.navigation_target OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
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
CREATE TRIGGER evidence_root BEFORE INSERT ON evidence_snapshots
WHEN NEW.trust!='data' OR (NEW.revision_id IS NULL)=(NEW.native_binding IS NULL)
OR (NEW.revision_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM representation_revisions r WHERE r.id=NEW.revision_id AND r.root_type=NEW.root_type AND r.root_id=NEW.root_id))
OR (NEW.native_binding IS NOT NULL AND (NEW.view!='native_capture' OR NEW.spans!='[]' OR (CASE WHEN json_valid(NEW.native_binding) THEN json_type(NEW.native_binding,'$')='object'
AND (SELECT count(*) FROM json_each(NEW.native_binding))=7
AND NOT EXISTS(SELECT 1 FROM json_each(NEW.native_binding) WHERE key NOT IN ('kind','requestId','snapshotId','textSnapshotHash','originalHash','nativeStateHash','provenance'))
AND json_extract(NEW.native_binding,'$.kind')='transient_snapshot'
AND (json_type(NEW.native_binding,'$.requestId')='text' AND length(json_extract(NEW.native_binding,'$.requestId'))=36 AND substr(json_extract(NEW.native_binding,'$.requestId'),9,1)='-' AND substr(json_extract(NEW.native_binding,'$.requestId'),14,1)='-' AND substr(json_extract(NEW.native_binding,'$.requestId'),19,1)='-' AND substr(json_extract(NEW.native_binding,'$.requestId'),24,1)='-' AND substr(json_extract(NEW.native_binding,'$.requestId'),15,1)='7' AND substr(json_extract(NEW.native_binding,'$.requestId'),20,1) IN ('8','9','a','b') AND length(replace(json_extract(NEW.native_binding,'$.requestId'),'-',''))=32 AND replace(json_extract(NEW.native_binding,'$.requestId'),'-','') NOT GLOB '*[^0-9a-f]*')
AND (json_type(NEW.native_binding,'$.snapshotId')='text' AND length(json_extract(NEW.native_binding,'$.snapshotId'))=36 AND substr(json_extract(NEW.native_binding,'$.snapshotId'),9,1)='-' AND substr(json_extract(NEW.native_binding,'$.snapshotId'),14,1)='-' AND substr(json_extract(NEW.native_binding,'$.snapshotId'),19,1)='-' AND substr(json_extract(NEW.native_binding,'$.snapshotId'),24,1)='-' AND substr(json_extract(NEW.native_binding,'$.snapshotId'),15,1)='7' AND substr(json_extract(NEW.native_binding,'$.snapshotId'),20,1) IN ('8','9','a','b') AND length(replace(json_extract(NEW.native_binding,'$.snapshotId'),'-',''))=32 AND replace(json_extract(NEW.native_binding,'$.snapshotId'),'-','') NOT GLOB '*[^0-9a-f]*')
AND (json_type(NEW.native_binding,'$.textSnapshotHash')='text' AND length(json_extract(NEW.native_binding,'$.textSnapshotHash'))=64 AND json_extract(NEW.native_binding,'$.textSnapshotHash') NOT GLOB '*[^0-9a-f]*')
AND (json_type(NEW.native_binding,'$.originalHash')='null' OR (json_type(NEW.native_binding,'$.originalHash')='text' AND length(json_extract(NEW.native_binding,'$.originalHash'))=64 AND json_extract(NEW.native_binding,'$.originalHash') NOT GLOB '*[^0-9a-f]*'))
AND ((NEW.root_type='note' AND json_extract(NEW.native_binding,'$.provenance')='captured_native_state' AND (json_type(NEW.native_binding,'$.nativeStateHash')='text' AND length(json_extract(NEW.native_binding,'$.nativeStateHash'))=64 AND json_extract(NEW.native_binding,'$.nativeStateHash') NOT GLOB '*[^0-9a-f]*') AND json_extract(NEW.native_binding,'$.originalHash')=json_extract(NEW.native_binding,'$.nativeStateHash')) OR (NEW.root_type='source' AND json_extract(NEW.native_binding,'$.provenance')='captured_current_legacy' AND json_type(NEW.native_binding,'$.nativeStateHash')='null')) ELSE 0 END) IS NOT 1))
BEGIN SELECT RAISE(ABORT,'EVIDENCE_INPUT_BINDING_INVALID'); END;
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
CREATE TRIGGER answer_evidence_links_stable_id BEFORE UPDATE ON answer_evidence_links WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_payload_scope_immutable BEFORE UPDATE ON evidence_snapshots WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_payload_owner_insert BEFORE INSERT ON evidence_snapshots WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (CASE WHEN NEW.revision_id IS NULL AND NEW.native_binding IS NOT NULL THEN json_array(NEW.root_type,NEW.root_id) ELSE (SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=NEW.revision_id AND v.root_type=NEW.root_type AND v.root_id=NEW.root_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.body_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.body_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.content_hash AND rag_sha256(p.bytes)=NEW.content_hash)) OR (NEW.auxiliary_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.auxiliary_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_payload_owner_update BEFORE UPDATE ON evidence_snapshots WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (CASE WHEN NEW.revision_id IS NULL AND NEW.native_binding IS NOT NULL THEN json_array(NEW.root_type,NEW.root_id) ELSE (SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=NEW.revision_id AND v.root_type=NEW.root_type AND v.root_id=NEW.root_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.body_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.body_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.content_hash AND rag_sha256(p.bytes)=NEW.content_hash)) OR (NEW.auxiliary_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.auxiliary_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER answer_evidence_links_payload_scope_immutable BEFORE UPDATE ON answer_evidence_links WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER answer_evidence_links_payload_owner_insert BEFORE INSERT ON answer_evidence_links WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (CASE WHEN NEW.revision_id IS NULL THEN (SELECT json_array(e.root_type,e.root_id) FROM citation_entries c JOIN evidence_snapshots e ON e.id=c.evidence_id WHERE c.id=NEW.citation_entry_id AND e.native_binding IS NOT NULL AND e.revision_id IS NULL) ELSE (SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=NEW.revision_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.location_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.location_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER answer_evidence_links_payload_owner_update BEFORE UPDATE ON answer_evidence_links WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (CASE WHEN NEW.revision_id IS NULL THEN (SELECT json_array(e.root_type,e.root_id) FROM citation_entries c JOIN evidence_snapshots e ON e.id=c.evidence_id WHERE c.id=NEW.citation_entry_id AND e.native_binding IS NOT NULL AND e.revision_id IS NULL) ELSE (SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=NEW.revision_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.location_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.location_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_native_body_insert BEFORE INSERT ON evidence_snapshots
WHEN NEW.native_binding IS NOT NULL AND (NEW.availability NOT IN ('available','unavailable','restricted') OR (NEW.availability='available' AND (NEW.payload_scope_key IS NULL OR NEW.body_payload_id IS NULL OR NEW.auxiliary_payload_id IS NULL)))
BEGIN SELECT RAISE(ABORT,'EVIDENCE_BODY_UNAVAILABLE'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_native_body_ended BEFORE UPDATE ON evidence_snapshots
WHEN NEW.native_binding IS NOT NULL AND (NEW.availability NOT IN ('available','unavailable','restricted') OR (OLD.availability!='available' AND NEW.availability='available'))
BEGIN SELECT RAISE(ABORT,'EVIDENCE_BODY_ENDED'); END;
--> statement-breakpoint
CREATE TRIGGER answer_evidence_native_target BEFORE INSERT ON answer_evidence_links
WHEN NEW.revision_id IS NULL AND (NEW.chunk_revision_id IS NOT NULL OR NOT EXISTS (
SELECT 1 FROM citation_entries c JOIN evidence_snapshots e ON e.id=c.evidence_id
JOIN derived_payloads p ON p.id=e.auxiliary_payload_id
WHERE c.id=NEW.citation_entry_id AND c.scope_type='message' AND c.scope_id=NEW.message_id
AND e.revision_id IS NULL AND e.native_binding IS NOT NULL AND e.availability='available'
AND e.payload_scope_key=NEW.payload_scope_key AND p.id=NEW.location_payload_id
AND p.scope_key=e.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash
AND CASE WHEN json_valid(p.bytes) THEN json_extract(p.bytes,'$.originalTextHash')=NEW.text_hash ELSE 0 END))
BEGIN SELECT RAISE(ABORT,'EVIDENCE_INPUT_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER citation_evidence_hash BEFORE INSERT ON citation_entries WHEN NEW.evidence_id IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM evidence_snapshots e WHERE e.id=NEW.evidence_id AND e.content_hash=NEW.content_hash)
BEGIN SELECT RAISE(ABORT,'CITATION_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundle_members_retained_owner_insert BEFORE INSERT ON evidence_bundle_members
WHEN EXISTS (SELECT 1 FROM evidence_bundles b WHERE b.id=NEW.bundle_id AND b.revision_id IS NOT NULL)
AND NOT EXISTS (SELECT 1 FROM evidence_bundles b JOIN evidence_snapshots e ON e.id=NEW.evidence_id
JOIN derived_payloads p ON p.id=b.auxiliary_payload_id
WHERE b.id=NEW.bundle_id AND e.revision_id=b.revision_id AND e.payload_scope_key=b.payload_scope_key AND e.availability='available'
AND CASE WHEN json_valid(p.bytes) THEN
json_extract(p.bytes,'$.schemaVersion')='retained-citation-bundle-v1'
AND json_extract(p.bytes,'$.bundleId')=b.id
AND json_extract(p.bytes,'$.memberRefs['||NEW.ordinal||'].evidenceId')=e.id
AND json_extract(p.bytes,'$.memberRefs['||NEW.ordinal||'].contentHash')=e.content_hash ELSE 0 END)
BEGIN SELECT RAISE(ABORT,'BUNDLE_MEMBER_BINDING_MISMATCH'); END;
--> statement-breakpoint
-- Keep the legacy structural digest contract. Source-retained derivations bind
-- their actual sent body plus the exact ordered immutable input reference set.
CREATE TRIGGER citation_bundle_hash BEFORE INSERT ON citation_entries WHEN NEW.bundle_id IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM evidence_bundles b WHERE b.id=NEW.bundle_id AND b.content_hash=NEW.content_hash AND (
(b.revision_id IS NULL AND b.content_hash=rag_sha256(json_object('relations',json(b.relations),'members',json((SELECT json_group_array(evidence_id) FROM (SELECT evidence_id FROM evidence_bundle_members WHERE bundle_id=b.id ORDER BY ordinal))))))
OR (b.revision_id IS NOT NULL AND b.availability='available' AND EXISTS (
SELECT 1 FROM derived_payloads p JOIN derived_payloads a ON a.id=b.auxiliary_payload_id
WHERE p.id=b.body_payload_id AND p.scope_key=b.payload_scope_key AND a.scope_key=b.payload_scope_key
AND p.content_hash=b.content_hash AND rag_sha256(p.bytes)=b.content_hash AND rag_sha256(a.bytes)=a.content_hash
AND CASE WHEN json_valid(p.bytes) AND json_valid(a.bytes) THEN
json_extract(p.bytes,'$.kind')='derived_native_aggregate'
AND json_extract(a.bytes,'$.schemaVersion')='retained-citation-bundle-v1'
AND json_extract(a.bytes,'$.bundleId')=b.id AND json_extract(a.bytes,'$.contentHash')=b.content_hash
AND json_array_length(a.bytes,'$.memberRefs')=(SELECT count(*) FROM evidence_bundle_members m WHERE m.bundle_id=b.id)
AND (SELECT count(*) FROM evidence_bundle_members m WHERE m.bundle_id=b.id)>0
AND json_extract(a.bytes,'$.memberRefs')=(SELECT json_group_array(json_object('type','evidence','evidenceId',e.id,'contentHash',e.content_hash)) FROM (SELECT * FROM evidence_bundle_members WHERE bundle_id=b.id ORDER BY ordinal) m JOIN evidence_snapshots e ON e.id=m.evidence_id)
AND json_extract(p.bytes,'$.orderedInputsHash')=rag_sha256((SELECT json_group_array(json_object('type','evidence','evidenceId',e.id,'contentHash',e.content_hash)) FROM (SELECT * FROM evidence_bundle_members WHERE bundle_id=b.id ORDER BY ordinal) m JOIN evidence_snapshots e ON e.id=m.evidence_id))
ELSE 0 END)))
)
BEGIN SELECT RAISE(ABORT,'CITATION_HASH_MISMATCH'); END;
--> statement-breakpoint
-- DROP/replace leaves SQLite's deferred violation counter referring to the
-- old table object. Check the real final graph before clearing that counter;
-- an invalid graph aborts the whole migration, including the copied tables.
CREATE TEMP TABLE native_evidence_foreign_keys_valid(ok INTEGER CHECK(ok=1));
--> statement-breakpoint
INSERT INTO native_evidence_foreign_keys_valid SELECT 0 FROM pragma_foreign_key_check;
--> statement-breakpoint
DROP TABLE native_evidence_foreign_keys_valid;
--> statement-breakpoint
PRAGMA defer_foreign_keys=OFF;
