-- Add named equivalents of 0071's inline UNIQUE constraints without rewriting
-- frozen migrations or replacing existing review identities and byte references.
CREATE UNIQUE INDEX semantic_review_bindings_claim_id_unique ON semantic_review_bindings(claim_id);
--> statement-breakpoint
CREATE UNIQUE INDEX semantic_review_bindings_conflict_group_id_unique ON semantic_review_bindings(conflict_group_id);
--> statement-breakpoint
CREATE UNIQUE INDEX semantic_review_events_preview_id_unique ON semantic_review_events(preview_id);
--> statement-breakpoint
CREATE UNIQUE INDEX semantic_review_events_version ON semantic_review_events(binding_id,version);
--> statement-breakpoint
CREATE UNIQUE INDEX semantic_review_confirmations_preview_id_unique ON semantic_review_confirmations(preview_id);
--> statement-breakpoint
CREATE UNIQUE INDEX semantic_review_confirmations_key ON semantic_review_confirmations(actor,idempotency_key);
--> statement-breakpoint
CREATE TRIGGER eval_attribution_reviews_payload_scope_immutable BEFORE UPDATE ON eval_attribution_reviews
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_attribution_reviews_payload_owner_insert BEFORE INSERT ON eval_attribution_reviews
WHEN (NEW.payload_scope_key IS NOT NULL AND NEW.payload_scope_key IS NOT (json_array('run',NEW.id,'evaluation-attribution-review-v1')))
 OR (NEW.note_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
 WHERE p.id=NEW.note_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash AND p.content_hash=NEW.note_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER eval_attribution_reviews_payload_owner_update BEFORE UPDATE ON eval_attribution_reviews
WHEN (NEW.payload_scope_key IS NOT NULL AND NEW.payload_scope_key IS NOT (json_array('run',NEW.id,'evaluation-attribution-review-v1')))
 OR (NEW.note_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
 WHERE p.id=NEW.note_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash AND p.content_hash=NEW.note_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_attempts_payload_scope_immutable BEFORE UPDATE ON eval_scoring_attempts
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_attempts_payload_owner_insert BEFORE INSERT ON eval_scoring_attempts
WHEN (NEW.payload_scope_key IS NOT NULL AND NEW.payload_scope_key IS NOT (json_array('run',NEW.id,'evaluation-scoring-v1')))
 OR (NEW.raw_judgment_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
 WHERE p.id=NEW.raw_judgment_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash AND p.content_hash=NEW.raw_judgment_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_attempts_payload_owner_update BEFORE UPDATE ON eval_scoring_attempts
WHEN (NEW.payload_scope_key IS NOT NULL AND NEW.payload_scope_key IS NOT (json_array('run',NEW.id,'evaluation-scoring-v1')))
 OR (NEW.raw_judgment_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
 WHERE p.id=NEW.raw_judgment_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash AND p.content_hash=NEW.raw_judgment_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_studies_payload_scope_immutable BEFORE UPDATE ON eval_judge_studies
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_studies_payload_owner_insert BEFORE INSERT ON eval_judge_studies
WHEN (NEW.payload_scope_key IS NOT NULL AND NEW.payload_scope_key IS NOT (json_array('dataset_version',NEW.dataset_version_id,'evaluation-judge-study-v1:'||NEW.id)))
 OR (NEW.attestation_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
 WHERE p.id=NEW.attestation_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash AND p.content_hash=NEW.attestation_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_studies_payload_owner_update BEFORE UPDATE ON eval_judge_studies
WHEN (NEW.payload_scope_key IS NOT NULL AND NEW.payload_scope_key IS NOT (json_array('dataset_version',NEW.dataset_version_id,'evaluation-judge-study-v1:'||NEW.id)))
 OR (NEW.attestation_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
 WHERE p.id=NEW.attestation_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash AND p.content_hash=NEW.attestation_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_human_reviews_payload_scope_immutable BEFORE UPDATE ON eval_judge_human_reviews
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_human_reviews_payload_owner_insert BEFORE INSERT ON eval_judge_human_reviews
WHEN (NEW.payload_scope_key IS NOT NULL AND NEW.payload_scope_key IS NOT ((SELECT json_array('dataset_version',s.dataset_version_id,'evaluation-judge-human-review-v1:'||NEW.id) FROM eval_judge_studies s WHERE s.id=NEW.study_id)))
 OR (NEW.basis_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
 WHERE p.id=NEW.basis_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash AND p.content_hash=NEW.basis_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_human_reviews_payload_owner_update BEFORE UPDATE ON eval_judge_human_reviews
WHEN (NEW.payload_scope_key IS NOT NULL AND NEW.payload_scope_key IS NOT ((SELECT json_array('dataset_version',s.dataset_version_id,'evaluation-judge-human-review-v1:'||NEW.id) FROM eval_judge_studies s WHERE s.id=NEW.study_id)))
 OR (NEW.basis_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
 WHERE p.id=NEW.basis_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash AND p.content_hash=NEW.basis_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_bindings_payload_scope_immutable BEFORE UPDATE ON semantic_review_bindings
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_bindings_payload_owner_insert BEFORE INSERT ON semantic_review_bindings
WHEN (NEW.payload_scope_key IS NOT NULL AND NEW.payload_scope_key IS NOT (CASE WHEN NEW.claim_id IS NOT NULL THEN json_array('artifact','claim_review:'||NEW.claim_id,'claim-review-v1') ELSE json_array('artifact','conflict_group:'||NEW.conflict_group_id,'conflict-review-v1') END))
 OR (NEW.binding_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
 WHERE p.id=NEW.binding_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_bindings_payload_owner_update BEFORE UPDATE ON semantic_review_bindings
WHEN (NEW.payload_scope_key IS NOT NULL AND NEW.payload_scope_key IS NOT (CASE WHEN NEW.claim_id IS NOT NULL THEN json_array('artifact','claim_review:'||NEW.claim_id,'claim-review-v1') ELSE json_array('artifact','conflict_group:'||NEW.conflict_group_id,'conflict-review-v1') END))
 OR (NEW.binding_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
 WHERE p.id=NEW.binding_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_events_payload_scope_immutable BEFORE UPDATE ON semantic_review_events
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_events_payload_owner_insert BEFORE INSERT ON semantic_review_events
WHEN (NEW.payload_scope_key IS NOT NULL AND NEW.payload_scope_key IS NOT ((SELECT b.payload_scope_key FROM semantic_review_bindings b WHERE b.id=NEW.binding_id)))
 OR (NEW.data_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
 WHERE p.id=NEW.data_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_events_payload_owner_update BEFORE UPDATE ON semantic_review_events
WHEN (NEW.payload_scope_key IS NOT NULL AND NEW.payload_scope_key IS NOT ((SELECT b.payload_scope_key FROM semantic_review_bindings b WHERE b.id=NEW.binding_id)))
 OR (NEW.data_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
 WHERE p.id=NEW.data_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
