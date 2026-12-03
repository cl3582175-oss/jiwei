ALTER TABLE `evidence_bundles` ADD `revision_id` text REFERENCES representation_revisions(id);--> statement-breakpoint
ALTER TABLE `evidence_bundles` ADD `payload_scope_key` text;--> statement-breakpoint
ALTER TABLE `evidence_bundles` ADD `body_payload_id` text REFERENCES derived_payloads(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `evidence_bundles` ADD `auxiliary_payload_id` text REFERENCES derived_payloads(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `evidence_bundles` ADD `availability` text DEFAULT 'unavailable' NOT NULL;--> statement-breakpoint
CREATE INDEX `evidence_bundles_payload_scope_key_idx` ON `evidence_bundles` (`payload_scope_key`);--> statement-breakpoint
CREATE INDEX `evidence_bundles_body_payload_id_fk` ON `evidence_bundles` (`body_payload_id`);--> statement-breakpoint
CREATE INDEX `evidence_bundles_auxiliary_payload_id_fk` ON `evidence_bundles` (`auxiliary_payload_id`);
--> statement-breakpoint
-- Legacy bundles remain unavailable. An old identity is never reattached to new
-- bytes; a retained source bundle has one actual immutable source revision.
CREATE TRIGGER evidence_bundles_payload_scope_immutable BEFORE UPDATE ON evidence_bundles
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundles_body_immutable BEFORE UPDATE ON evidence_bundles
WHEN NEW.revision_id IS NOT OLD.revision_id
OR (NEW.body_payload_id IS NOT NULL AND NEW.body_payload_id IS NOT OLD.body_payload_id)
OR (NEW.auxiliary_payload_id IS NOT NULL AND NEW.auxiliary_payload_id IS NOT OLD.auxiliary_payload_id)
OR (OLD.availability!='available' AND NEW.availability='available')
BEGIN SELECT RAISE(ABORT,'BUNDLE_IDENTITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundles_body_values_insert BEFORE INSERT ON evidence_bundles
WHEN NEW.availability NOT IN ('available','unavailable','restricted')
OR (NEW.availability='available' AND (NEW.revision_id IS NULL OR NEW.payload_scope_key IS NULL OR NEW.body_payload_id IS NULL OR NEW.auxiliary_payload_id IS NULL))
BEGIN SELECT RAISE(ABORT,'BUNDLE_BODY_UNAVAILABLE'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundles_body_values_update BEFORE UPDATE ON evidence_bundles
WHEN NEW.availability NOT IN ('available','unavailable','restricted')
BEGIN SELECT RAISE(ABORT,'BUNDLE_BODY_UNAVAILABLE'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundles_body_detached AFTER UPDATE ON evidence_bundles
WHEN (OLD.body_payload_id IS NOT NULL AND NEW.body_payload_id IS NULL)
OR (OLD.auxiliary_payload_id IS NOT NULL AND NEW.auxiliary_payload_id IS NULL)
BEGIN UPDATE evidence_bundles SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundles_payload_owner_insert BEFORE INSERT ON evidence_bundles
WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN
json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=NEW.revision_id)
OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END))
OR (NEW.body_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.body_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.content_hash AND rag_sha256(p.bytes)=NEW.content_hash))
OR (NEW.auxiliary_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.auxiliary_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_bundles_payload_owner_update BEFORE UPDATE ON evidence_bundles
WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN
json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=NEW.revision_id)
OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END))
OR (NEW.body_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.body_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.content_hash AND rag_sha256(p.bytes)=NEW.content_hash))
OR (NEW.auxiliary_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.auxiliary_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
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
DROP TRIGGER citation_bundle_hash;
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
