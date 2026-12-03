CREATE TABLE semantic_review_bindings (
 id TEXT PRIMARY KEY NOT NULL, claim_id TEXT UNIQUE REFERENCES claim_reviews(id), conflict_group_id TEXT UNIQUE REFERENCES conflict_groups(id),
 message_id TEXT, actor TEXT NOT NULL, payload_scope_key TEXT NOT NULL,
 binding_payload_id TEXT REFERENCES derived_payloads(id) ON DELETE SET NULL, availability TEXT NOT NULL, created_at INTEGER NOT NULL,
 CHECK((claim_id IS NOT NULL)+(conflict_group_id IS NOT NULL)=1),
 CHECK(id=coalesce(claim_id,conflict_group_id)), CHECK((claim_id IS NOT NULL AND message_id IS NOT NULL) OR (conflict_group_id IS NOT NULL AND message_id IS NULL))
);
--> statement-breakpoint
CREATE INDEX semantic_review_bindings_message ON semantic_review_bindings(message_id,created_at,id);
--> statement-breakpoint
CREATE TABLE semantic_review_events (
 id TEXT PRIMARY KEY NOT NULL, binding_id TEXT NOT NULL REFERENCES semantic_review_bindings(id), version INTEGER NOT NULL,
 kind TEXT NOT NULL, actor TEXT NOT NULL, job_id TEXT, run_id TEXT,
 preview_id TEXT NOT NULL UNIQUE REFERENCES change_previews(id), payload_scope_key TEXT NOT NULL,
 data_payload_id TEXT REFERENCES derived_payloads(id) ON DELETE SET NULL, availability TEXT NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(binding_id,version), CHECK(kind IN ('human_conclusion','model_suggestion')),
 CHECK((kind='human_conclusion' AND job_id IS NULL AND run_id IS NULL) OR (kind='model_suggestion' AND job_id IS NOT NULL AND run_id IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE semantic_review_confirmations (
 id TEXT PRIMARY KEY NOT NULL, preview_id TEXT NOT NULL UNIQUE REFERENCES change_previews(id), binding_id TEXT NOT NULL REFERENCES semantic_review_bindings(id),
 actor TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, receipt TEXT NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(actor,idempotency_key)
);
--> statement-breakpoint
CREATE UNIQUE INDEX semantic_review_events_model_job ON semantic_review_events(binding_id,job_id) WHERE kind='model_suggestion';
--> statement-breakpoint
CREATE TRIGGER semantic_review_bindings_values BEFORE INSERT ON semantic_review_bindings
WHEN EXISTS(SELECT 1 FROM semantic_review_bindings WHERE id=NEW.id OR claim_id=NEW.claim_id OR conflict_group_id=NEW.conflict_group_id)
 OR length(NEW.actor)=0 OR length(NEW.actor)>128 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR NEW.availability<>'available' OR NEW.binding_payload_id IS NULL
 OR NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.binding_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=rag_sha256(p.bytes)
 AND CASE WHEN NEW.claim_id IS NOT NULL THEN p.scope_key=json_array('artifact','claim_review:'||NEW.claim_id,'claim-review-v1')
 ELSE p.scope_key=json_array('artifact','conflict_group:'||NEW.conflict_group_id,'conflict-review-v1') END
 AND CASE WHEN json_valid(CAST(p.bytes AS TEXT)) THEN json_extract(CAST(p.bytes AS TEXT),'$.schemaVersion')='semantic-review-binding-v1'
 AND json_extract(CAST(p.bytes AS TEXT),'$.subject.id')=NEW.id AND json_extract(CAST(p.bytes AS TEXT),'$.actor')=NEW.actor
 AND json_extract(CAST(p.bytes AS TEXT),'$.messageId') IS NEW.message_id ELSE 0 END)
 OR (NEW.claim_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM claim_reviews c JOIN messages m ON m.id=NEW.message_id
 WHERE c.id=NEW.claim_id AND c.payload_scope_key=NEW.payload_scope_key AND c.availability='available' AND c.claim_payload_id IS NOT NULL
 AND m.role='assistant' AND m.status='done'))
 OR (NEW.conflict_group_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM conflict_groups c WHERE c.id=NEW.conflict_group_id AND c.payload_scope_key=NEW.payload_scope_key AND c.availability='available' AND c.condition_payload_id IS NOT NULL))
BEGIN SELECT RAISE(ABORT,'SEMANTIC_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_events_values BEFORE INSERT ON semantic_review_events
WHEN EXISTS(SELECT 1 FROM semantic_review_events WHERE id=NEW.id OR preview_id=NEW.preview_id)
 OR NEW.version<>(SELECT coalesce(max(version),0)+1 FROM semantic_review_events WHERE binding_id=NEW.binding_id)
 OR typeof(NEW.version)<>'integer' OR NEW.version<1 OR NEW.version>9007199254740991
 OR length(NEW.actor)=0 OR length(NEW.actor)>128 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR NEW.availability<>'available' OR NEW.data_payload_id IS NULL
 OR NOT EXISTS(SELECT 1 FROM semantic_review_bindings b JOIN derived_payloads d ON d.id=NEW.data_payload_id
 JOIN change_previews p ON p.id=NEW.preview_id JOIN derived_payloads f ON f.id=p.impact_payload_id
 WHERE b.id=NEW.binding_id AND b.actor=NEW.actor AND b.availability='available' AND b.binding_payload_id IS NOT NULL
 AND b.payload_scope_key=NEW.payload_scope_key AND d.scope_key=NEW.payload_scope_key AND d.content_hash=rag_sha256(d.bytes)
 AND p.action='semantic_review' AND p.consumed_at=NEW.created_at AND p.expires_at>NEW.created_at AND p.availability='available'
 AND f.scope_key=p.payload_scope_key AND f.content_hash=p.content_hash AND p.content_hash=rag_sha256(f.bytes)
 AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) AND json_valid(CAST(f.bytes AS TEXT)) THEN
 json_extract(CAST(d.bytes AS TEXT),'$.id')=NEW.id AND json_extract(CAST(d.bytes AS TEXT),'$.kind')=NEW.kind
 AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor AND json_extract(CAST(d.bytes AS TEXT),'$.version')=NEW.version
 AND json_extract(CAST(d.bytes AS TEXT),'$.jobId') IS NEW.job_id AND json_extract(CAST(d.bytes AS TEXT),'$.runId') IS NEW.run_id
 AND json_extract(CAST(d.bytes AS TEXT),'$.createdAt')=NEW.created_at
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.subject.id')=NEW.binding_id
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.expectedVersion')=NEW.version-1
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.action')=NEW.kind
 AND json_extract(CAST(f.bytes AS TEXT),'$.actor')=NEW.actor
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.conclusion.id')=NEW.id
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.conclusion.actor')=NEW.actor
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.conclusion.version')=NEW.version
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.conclusion.kind')=NEW.kind
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.conclusion.jobId') IS NEW.job_id
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.conclusion.runId') IS NEW.run_id
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.conclusion.verdict')=json_extract(CAST(d.bytes AS TEXT),'$.verdict')
 AND json_extract(CAST(f.bytes AS TEXT),'$.preview.conclusion.note')=json_extract(CAST(d.bytes AS TEXT),'$.note')
 AND json_extract(CAST(d.bytes AS TEXT),'$.semanticSupport')='unverified'
 ELSE 0 END)
BEGIN SELECT RAISE(ABORT,'SEMANTIC_EVENT_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_confirmations_values BEFORE INSERT ON semantic_review_confirmations
WHEN EXISTS(SELECT 1 FROM semantic_review_confirmations WHERE id=NEW.id OR preview_id=NEW.preview_id OR (actor=NEW.actor AND idempotency_key=NEW.idempotency_key))
 OR length(NEW.idempotency_key)<16 OR length(NEW.idempotency_key)>128 OR length(NEW.request_hash)<>64 OR NEW.request_hash GLOB '*[^0-9a-f]*'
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
BEGIN SELECT RAISE(ABORT,'SEMANTIC_CONFIRMATION_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_bindings_immutable BEFORE UPDATE ON semantic_review_bindings
 WHEN NEW.id IS NOT OLD.id OR NEW.claim_id IS NOT OLD.claim_id OR NEW.conflict_group_id IS NOT OLD.conflict_group_id OR NEW.message_id IS NOT OLD.message_id OR NEW.actor IS NOT OLD.actor OR NEW.payload_scope_key IS NOT OLD.payload_scope_key OR NEW.created_at IS NOT OLD.created_at OR (NEW.binding_payload_id IS NOT NULL AND NEW.binding_payload_id IS NOT OLD.binding_payload_id)
 OR NEW.availability NOT IN ('available','unavailable') OR (OLD.availability='unavailable' AND NEW.availability<>'unavailable')
 OR (NEW.binding_payload_id IS NULL AND NEW.availability<>'unavailable')
 BEGIN SELECT RAISE(ABORT,'SEMANTIC_REVIEW_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_bindings_retain_identity BEFORE DELETE ON semantic_review_bindings BEGIN SELECT RAISE(ABORT,'SEMANTIC_REVIEW_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_bindings_detach AFTER UPDATE ON semantic_review_bindings WHEN NEW.availability='unavailable' AND NEW.binding_payload_id IS NOT NULL
 BEGIN UPDATE semantic_review_bindings SET binding_payload_id=NULL WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_events_immutable BEFORE UPDATE ON semantic_review_events
 WHEN NEW.id IS NOT OLD.id OR NEW.binding_id IS NOT OLD.binding_id OR NEW.version IS NOT OLD.version OR NEW.kind IS NOT OLD.kind OR NEW.actor IS NOT OLD.actor OR NEW.job_id IS NOT OLD.job_id OR NEW.run_id IS NOT OLD.run_id OR NEW.preview_id IS NOT OLD.preview_id OR NEW.payload_scope_key IS NOT OLD.payload_scope_key OR NEW.created_at IS NOT OLD.created_at OR (NEW.data_payload_id IS NOT NULL AND NEW.data_payload_id IS NOT OLD.data_payload_id)
 OR NEW.availability NOT IN ('available','unavailable') OR (OLD.availability='unavailable' AND NEW.availability<>'unavailable')
 OR (NEW.data_payload_id IS NULL AND NEW.availability<>'unavailable')
 BEGIN SELECT RAISE(ABORT,'SEMANTIC_REVIEW_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_events_retain_identity BEFORE DELETE ON semantic_review_events BEGIN SELECT RAISE(ABORT,'SEMANTIC_REVIEW_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_events_detach AFTER UPDATE ON semantic_review_events WHEN NEW.availability='unavailable' AND NEW.data_payload_id IS NOT NULL
 BEGIN UPDATE semantic_review_events SET data_payload_id=NULL WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_confirmations_immutable BEFORE UPDATE ON semantic_review_confirmations BEGIN SELECT RAISE(ABORT,'SEMANTIC_REVIEW_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER semantic_review_confirmations_retain_identity BEFORE DELETE ON semantic_review_confirmations BEGIN SELECT RAISE(ABORT,'SEMANTIC_REVIEW_IMMUTABLE'); END;
