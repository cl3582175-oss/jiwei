ALTER TABLE `evidence_snapshots` ADD `web_binding` text;
--> statement-breakpoint
-- Web input captures use their real producer receipt and a message-owned
-- erasable payload scope. No SourceIR/native identity is manufactured.
DROP TRIGGER evidence_snapshots_payload_owner_insert;
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_payload_owner_insert BEFORE INSERT ON evidence_snapshots WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (CASE WHEN NEW.web_binding IS NOT NULL THEN json_array('artifact','web_evidence:'||NEW.id) WHEN NEW.revision_id IS NULL AND NEW.native_binding IS NOT NULL THEN json_array(NEW.root_type,NEW.root_id) ELSE (SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=NEW.revision_id AND v.root_type=NEW.root_type AND v.root_id=NEW.root_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.body_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.body_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.content_hash AND rag_sha256(p.bytes)=NEW.content_hash)) OR (NEW.auxiliary_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.auxiliary_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
DROP TRIGGER evidence_snapshots_payload_owner_update;
--> statement-breakpoint
CREATE TRIGGER evidence_snapshots_payload_owner_update BEFORE UPDATE ON evidence_snapshots WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (CASE WHEN NEW.web_binding IS NOT NULL THEN json_array('artifact','web_evidence:'||NEW.id) WHEN NEW.revision_id IS NULL AND NEW.native_binding IS NOT NULL THEN json_array(NEW.root_type,NEW.root_id) ELSE (SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=NEW.revision_id AND v.root_type=NEW.root_type AND v.root_id=NEW.root_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.body_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.body_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.content_hash AND rag_sha256(p.bytes)=NEW.content_hash)) OR (NEW.auxiliary_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.auxiliary_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
DROP TRIGGER answer_evidence_links_payload_owner_insert;
--> statement-breakpoint
CREATE TRIGGER answer_evidence_links_payload_owner_insert BEFORE INSERT ON answer_evidence_links WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (CASE WHEN NEW.revision_id IS NULL THEN (SELECT CASE WHEN e.web_binding IS NOT NULL THEN json_array('artifact','web_evidence:'||e.id) ELSE json_array(e.root_type,e.root_id) END FROM citation_entries c JOIN evidence_snapshots e ON e.id=c.evidence_id WHERE c.id=NEW.citation_entry_id AND (e.native_binding IS NOT NULL OR e.web_binding IS NOT NULL) AND e.revision_id IS NULL) ELSE (SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=NEW.revision_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.location_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.location_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
DROP TRIGGER answer_evidence_links_payload_owner_update;
--> statement-breakpoint
CREATE TRIGGER answer_evidence_links_payload_owner_update BEFORE UPDATE ON answer_evidence_links WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (CASE WHEN NEW.revision_id IS NULL THEN (SELECT CASE WHEN e.web_binding IS NOT NULL THEN json_array('artifact','web_evidence:'||e.id) ELSE json_array(e.root_type,e.root_id) END FROM citation_entries c JOIN evidence_snapshots e ON e.id=c.evidence_id WHERE c.id=NEW.citation_entry_id AND (e.native_binding IS NOT NULL OR e.web_binding IS NOT NULL) AND e.revision_id IS NULL) ELSE (SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=NEW.revision_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.location_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.location_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
DROP TRIGGER answer_evidence_native_target;
--> statement-breakpoint
CREATE TRIGGER answer_evidence_native_target BEFORE INSERT ON answer_evidence_links
WHEN NEW.revision_id IS NULL AND (NEW.chunk_revision_id IS NOT NULL OR NOT EXISTS (
SELECT 1 FROM citation_entries c JOIN evidence_snapshots e ON e.id=c.evidence_id
JOIN derived_payloads p ON p.id=e.auxiliary_payload_id
WHERE c.id=NEW.citation_entry_id AND c.scope_type='message' AND c.scope_id=NEW.message_id
AND e.revision_id IS NULL AND (e.native_binding IS NOT NULL OR e.web_binding IS NOT NULL) AND e.availability='available'
AND e.payload_scope_key=NEW.payload_scope_key AND p.id=NEW.location_payload_id
AND p.scope_key=e.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash
AND CASE WHEN json_valid(p.bytes) THEN json_extract(p.bytes,'$.originalTextHash')=NEW.text_hash ELSE 0 END))
BEGIN SELECT RAISE(ABORT,'EVIDENCE_INPUT_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_web_binding_immutable BEFORE UPDATE ON evidence_snapshots
WHEN NEW.web_binding IS NOT OLD.web_binding
BEGIN SELECT RAISE(ABORT,'EVIDENCE_INPUT_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_web_input_insert BEFORE INSERT ON evidence_snapshots
WHEN NEW.web_binding IS NOT NULL AND (
NEW.root_type!='web' OR NEW.root_id!=NEW.id OR NEW.revision_id IS NOT NULL OR NEW.native_binding IS NOT NULL
OR NEW.trust!='data' OR NEW.view!='web_capture' OR NEW.spans!='[]'
OR (CASE WHEN json_valid(NEW.web_binding) THEN json_type(NEW.web_binding)='object'
AND (SELECT count(*) FROM json_each(NEW.web_binding))=4
AND NOT EXISTS(SELECT 1 FROM json_each(NEW.web_binding) WHERE key NOT IN ('kind','requestId','view','capturedInputHash'))
AND json_extract(NEW.web_binding,'$.kind')='captured_web_input'
AND json_extract(NEW.web_binding,'$.view') IN ('search_result','read_page','retained_citation')
AND json_type(NEW.web_binding,'$.requestId')='text'
AND length(json_extract(NEW.web_binding,'$.requestId'))=36
AND substr(json_extract(NEW.web_binding,'$.requestId'),9,1)='-'
AND substr(json_extract(NEW.web_binding,'$.requestId'),14,1)='-'
AND substr(json_extract(NEW.web_binding,'$.requestId'),19,1)='-'
AND substr(json_extract(NEW.web_binding,'$.requestId'),24,1)='-'
AND substr(json_extract(NEW.web_binding,'$.requestId'),15,1)='7'
AND substr(json_extract(NEW.web_binding,'$.requestId'),20,1) IN ('8','9','a','b')
AND length(replace(json_extract(NEW.web_binding,'$.requestId'),'-',''))=32
AND replace(json_extract(NEW.web_binding,'$.requestId'),'-','') NOT GLOB '*[^0-9a-f]*'
AND json_type(NEW.web_binding,'$.capturedInputHash')='text'
AND length(json_extract(NEW.web_binding,'$.capturedInputHash'))=64
AND json_extract(NEW.web_binding,'$.capturedInputHash') NOT GLOB '*[^0-9a-f]*'
ELSE 0 END) IS NOT 1)
BEGIN SELECT RAISE(ABORT,'EVIDENCE_INPUT_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_web_body_insert BEFORE INSERT ON evidence_snapshots
WHEN NEW.web_binding IS NOT NULL AND (NEW.availability NOT IN ('available','unavailable','restricted')
OR (NEW.availability='available' AND (NEW.payload_scope_key IS NULL OR NEW.body_payload_id IS NULL OR NEW.auxiliary_payload_id IS NULL))
OR NOT EXISTS(SELECT 1 FROM derived_payloads p JOIN messages m ON m.id=json_extract(p.bytes,'$.messageId')
JOIN conversations c ON c.id=m.conversation_id AND c.incognito=0 AND c.deleted_at IS NULL
WHERE p.id=NEW.auxiliary_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash
AND CASE WHEN json_valid(p.bytes) THEN json_extract(p.bytes,'$.schemaVersion')='retained-web-citation-v1'
AND json_extract(p.bytes,'$.evidenceId')=NEW.id AND m.role='assistant'
AND json_extract(p.bytes,'$.contentHash')=NEW.content_hash AND json_extract(p.bytes,'$.webBinding')=json(NEW.web_binding)
AND json_extract(p.bytes,'$.webInput.vaultId')=NEW.vault_id
AND json_extract(p.bytes,'$.webInput.view')=json_extract(NEW.web_binding,'$.view')
AND json_extract(p.bytes,'$.webInput.capturedInputHash')=json_extract(NEW.web_binding,'$.capturedInputHash')
AND json_type(p.bytes,'$.originalText')='text' AND rag_sha256(json_extract(p.bytes,'$.originalText'))=json_extract(p.bytes,'$.originalTextHash')
AND NEW.payload_scope_key=json_array('artifact','web_evidence:'||NEW.id,json_array('web-evidence-v1',m.id)||'')
ELSE 0 END))
BEGIN SELECT RAISE(ABORT,'EVIDENCE_BODY_UNAVAILABLE'); END;
--> statement-breakpoint
CREATE TRIGGER evidence_web_body_ended BEFORE UPDATE ON evidence_snapshots
WHEN NEW.web_binding IS NOT NULL AND (NEW.availability NOT IN ('available','unavailable','restricted')
OR (OLD.availability!='available' AND NEW.availability='available'))
BEGIN SELECT RAISE(ABORT,'EVIDENCE_BODY_ENDED'); END;

--> statement-breakpoint
DROP TRIGGER payload_scope_shape;
--> statement-breakpoint
CREATE TRIGGER payload_scope_shape BEFORE INSERT ON derived_payloads WHEN typeof(NEW.bytes)!='blob' OR CASE WHEN json_valid(NEW.scope_key) THEN
 json_type(NEW.scope_key)!='array' OR json_array_length(NEW.scope_key)!=3
 OR json_type(NEW.scope_key,'$[0]')!='text' OR json_type(NEW.scope_key,'$[1]')!='text' OR json_type(NEW.scope_key,'$[2]')!='text'
 OR json_extract(NEW.scope_key,'$[0]') NOT IN ('note','source','run','dataset_version','artifact')
 OR length(json_extract(NEW.scope_key,'$[1]'))=0 OR length(json_extract(NEW.scope_key,'$[2]'))=0
 OR (json_extract(NEW.scope_key,'$[0]')='artifact' AND NOT (json_extract(NEW.scope_key,'$[1]') GLOB 'answer_feedback:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'web_evidence:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'change_preview:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'index_publication:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'index_candidate_decision:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'claim_review:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'conflict_group:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'knowledge_gap_candidate:?*')) ELSE 1 END BEGIN SELECT RAISE(ABORT,'PAYLOAD_SCOPE_INVALID'); END;

--> statement-breakpoint
DROP TRIGGER evidence_root;
--> statement-breakpoint
CREATE TRIGGER evidence_root BEFORE INSERT ON evidence_snapshots
WHEN NEW.web_binding IS NULL AND (NEW.trust!='data' OR (NEW.revision_id IS NULL)=(NEW.native_binding IS NULL)
OR (NEW.revision_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM representation_revisions r WHERE r.id=NEW.revision_id AND r.root_type=NEW.root_type AND r.root_id=NEW.root_id))
OR (NEW.native_binding IS NOT NULL AND (NEW.view!='native_capture' OR NEW.spans!='[]' OR (CASE WHEN json_valid(NEW.native_binding) THEN json_type(NEW.native_binding,'$')='object'
AND (SELECT count(*) FROM json_each(NEW.native_binding))=7
AND NOT EXISTS(SELECT 1 FROM json_each(NEW.native_binding) WHERE key NOT IN ('kind','requestId','snapshotId','textSnapshotHash','originalHash','nativeStateHash','provenance'))
AND json_extract(NEW.native_binding,'$.kind')='transient_snapshot'
AND (json_type(NEW.native_binding,'$.requestId')='text' AND length(json_extract(NEW.native_binding,'$.requestId'))=36 AND substr(json_extract(NEW.native_binding,'$.requestId'),9,1)='-' AND substr(json_extract(NEW.native_binding,'$.requestId'),14,1)='-' AND substr(json_extract(NEW.native_binding,'$.requestId'),19,1)='-' AND substr(json_extract(NEW.native_binding,'$.requestId'),24,1)='-' AND substr(json_extract(NEW.native_binding,'$.requestId'),15,1)='7' AND substr(json_extract(NEW.native_binding,'$.requestId'),20,1) IN ('8','9','a','b') AND length(replace(json_extract(NEW.native_binding,'$.requestId'),'-',''))=32 AND replace(json_extract(NEW.native_binding,'$.requestId'),'-','') NOT GLOB '*[^0-9a-f]*')
AND (json_type(NEW.native_binding,'$.snapshotId')='text' AND length(json_extract(NEW.native_binding,'$.snapshotId'))=36 AND substr(json_extract(NEW.native_binding,'$.snapshotId'),9,1)='-' AND substr(json_extract(NEW.native_binding,'$.snapshotId'),14,1)='-' AND substr(json_extract(NEW.native_binding,'$.snapshotId'),19,1)='-' AND substr(json_extract(NEW.native_binding,'$.snapshotId'),24,1)='-' AND substr(json_extract(NEW.native_binding,'$.snapshotId'),15,1)='7' AND substr(json_extract(NEW.native_binding,'$.snapshotId'),20,1) IN ('8','9','a','b') AND length(replace(json_extract(NEW.native_binding,'$.snapshotId'),'-',''))=32 AND replace(json_extract(NEW.native_binding,'$.snapshotId'),'-','') NOT GLOB '*[^0-9a-f]*')
AND (json_type(NEW.native_binding,'$.textSnapshotHash')='text' AND length(json_extract(NEW.native_binding,'$.textSnapshotHash'))=64 AND json_extract(NEW.native_binding,'$.textSnapshotHash') NOT GLOB '*[^0-9a-f]*')
AND (json_type(NEW.native_binding,'$.originalHash')='null' OR (json_type(NEW.native_binding,'$.originalHash')='text' AND length(json_extract(NEW.native_binding,'$.originalHash'))=64 AND json_extract(NEW.native_binding,'$.originalHash') NOT GLOB '*[^0-9a-f]*'))
AND ((NEW.root_type='note' AND json_extract(NEW.native_binding,'$.provenance')='captured_native_state' AND (json_type(NEW.native_binding,'$.nativeStateHash')='text' AND length(json_extract(NEW.native_binding,'$.nativeStateHash'))=64 AND json_extract(NEW.native_binding,'$.nativeStateHash') NOT GLOB '*[^0-9a-f]*') AND json_extract(NEW.native_binding,'$.originalHash')=json_extract(NEW.native_binding,'$.nativeStateHash')) OR (NEW.root_type='source' AND json_extract(NEW.native_binding,'$.provenance')='captured_current_legacy' AND json_type(NEW.native_binding,'$.nativeStateHash')='null') OR (NEW.root_type IN ('note','source') AND json_extract(NEW.native_binding,'$.provenance')='captured_annotation_state' AND json_type(NEW.native_binding,'$.originalHash')='null' AND json_type(NEW.native_binding,'$.nativeStateHash')='null')) ELSE 0 END) IS NOT 1))
) BEGIN SELECT RAISE(ABORT,'EVIDENCE_INPUT_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER citation_web_owner BEFORE INSERT ON citation_entries
WHEN NEW.evidence_id IS NOT NULL AND EXISTS(SELECT 1 FROM evidence_snapshots e WHERE e.id=NEW.evidence_id AND e.web_binding IS NOT NULL)
AND NOT EXISTS(SELECT 1 FROM evidence_snapshots e JOIN derived_payloads p ON p.id=e.auxiliary_payload_id
WHERE e.id=NEW.evidence_id AND NEW.scope_type='message' AND e.availability='available'
AND p.scope_key=e.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash
AND CASE WHEN json_valid(p.bytes) THEN json_extract(p.bytes,'$.messageId')=NEW.scope_id
AND json_extract(p.bytes,'$.evidenceId')=e.id AND json_extract(p.bytes,'$.contentHash')=NEW.content_hash ELSE 0 END)
BEGIN SELECT RAISE(ABORT,'WEB_EVIDENCE_OWNER_MISMATCH'); END;
