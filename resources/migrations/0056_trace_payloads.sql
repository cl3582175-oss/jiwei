ALTER TABLE `rag_runs` ADD `trace_payload_id` text REFERENCES derived_payloads(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `rag_runs` ADD `trace_hash` text;
--> statement-breakpoint
CREATE INDEX rag_runs_trace_payload_id_fk ON rag_runs(trace_payload_id);
--> statement-breakpoint
CREATE TRIGGER rag_runs_trace_owner_insert BEFORE INSERT ON rag_runs
WHEN (NEW.trace_hash IS NOT NULL AND (length(NEW.trace_hash)!=64 OR NEW.trace_hash GLOB '*[^0-9a-f]*'))
OR (NEW.trace_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
WHERE p.id=NEW.trace_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.trace_hash AND rag_sha256(p.bytes)=NEW.trace_hash))
BEGIN SELECT RAISE(ABORT,'TRACE_PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_trace_owner_update BEFORE UPDATE ON rag_runs
WHEN NEW.trace_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
WHERE p.id=NEW.trace_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.trace_hash AND rag_sha256(p.bytes)=NEW.trace_hash)
BEGIN SELECT RAISE(ABORT,'TRACE_PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_trace_immutable BEFORE UPDATE ON rag_runs
WHEN NEW.trace_hash IS NOT OLD.trace_hash OR (NEW.trace_payload_id IS NOT NULL AND NEW.trace_payload_id IS NOT OLD.trace_payload_id)
BEGIN SELECT RAISE(ABORT,'TRACE_IDENTITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_trace_detached AFTER UPDATE ON rag_runs
WHEN OLD.trace_payload_id IS NOT NULL AND NEW.trace_payload_id IS NULL
BEGIN UPDATE rag_runs SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
DROP TRIGGER access_policy_messages_update;
--> statement-breakpoint
-- Main-owned diagnostic receipts contain no authorization input. All other
-- fields, including unknown/invalid contexts, remain conservatively tracked.
CREATE TRIGGER access_policy_messages_update AFTER UPDATE ON messages
WHEN (NEW.context IS NOT NULL OR OLD.context IS NOT NULL) AND (
NEW.conversation_id IS NOT OLD.conversation_id OR
(CASE WHEN json_valid(NEW.context) THEN
  CASE WHEN json_type(NEW.context)='object' THEN json_remove(NEW.context,'$.knowledgeTrace','$.modelTransport') ELSE NEW.context END
 ELSE NEW.context END)
IS NOT
(CASE WHEN json_valid(OLD.context) THEN
  CASE WHEN json_type(OLD.context)='object' THEN json_remove(OLD.context,'$.knowledgeTrace','$.modelTransport') ELSE OLD.context END
 ELSE OLD.context END))
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
