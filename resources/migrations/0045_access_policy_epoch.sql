CREATE TABLE `access_policy_revision` (
  `singleton` integer PRIMARY KEY NOT NULL CONSTRAINT access_policy_singleton CHECK (`singleton` = 1),
  `epoch` integer NOT NULL CONSTRAINT access_policy_safe_epoch CHECK (typeof(`epoch`) = 'integer' AND `epoch` BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
INSERT INTO access_policy_revision(singleton,epoch) VALUES(1,0);
--> statement-breakpoint
CREATE TRIGGER access_policy_no_replace BEFORE INSERT ON access_policy_revision WHEN EXISTS (SELECT 1 FROM access_policy_revision) BEGIN SELECT RAISE(ABORT,'POLICY_EPOCH_REPLACE'); END;
--> statement-breakpoint
CREATE TRIGGER access_policy_no_delete BEFORE DELETE ON access_policy_revision BEGIN SELECT RAISE(ABORT,'POLICY_EPOCH_DELETE'); END;
--> statement-breakpoint
CREATE TRIGGER access_policy_monotonic BEFORE UPDATE ON access_policy_revision
WHEN NEW.singleton != OLD.singleton OR NEW.epoch != OLD.epoch + 1
BEGIN SELECT RAISE(ABORT,'POLICY_EPOCH_NON_MONOTONIC'); END;
--> statement-breakpoint
CREATE TRIGGER access_policy_notes_insert AFTER INSERT ON notes
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_notes_update AFTER UPDATE ON notes WHEN NEW.id IS NOT OLD.id OR NEW.ai_excluded IS NOT OLD.ai_excluded OR NEW.deleted_at IS NOT OLD.deleted_at
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_notes_delete AFTER DELETE ON notes
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_sources_insert AFTER INSERT ON sources
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_sources_update AFTER UPDATE ON sources WHEN NEW.id IS NOT OLD.id OR NEW.ai_excluded IS NOT OLD.ai_excluded OR NEW.deleted_at IS NOT OLD.deleted_at OR NEW.space IS NOT OLD.space
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_sources_delete AFTER DELETE ON sources
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_conversations_insert AFTER INSERT ON conversations
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_conversations_update AFTER UPDATE ON conversations WHEN NEW.id IS NOT OLD.id OR NEW.project_id IS NOT OLD.project_id OR NEW.incognito IS NOT OLD.incognito OR NEW.deleted_at IS NOT OLD.deleted_at OR NEW.meta IS NOT OLD.meta OR NEW.scope IS NOT OLD.scope
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_conversations_delete AFTER DELETE ON conversations
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_chat_projects_insert AFTER INSERT ON chat_projects
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_chat_projects_update AFTER UPDATE ON chat_projects WHEN NEW.id IS NOT OLD.id OR NEW.deleted_at IS NOT OLD.deleted_at OR NEW.library_scope IS NOT OLD.library_scope
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_chat_projects_delete AFTER DELETE ON chat_projects
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_decisions_insert AFTER INSERT ON decisions
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_decisions_update AFTER UPDATE ON decisions WHEN NEW.id IS NOT OLD.id OR NEW.deleted_at IS NOT OLD.deleted_at OR NEW.memo IS NOT OLD.memo
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_decisions_delete AFTER DELETE ON decisions
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_conversation_attachments_insert AFTER INSERT ON conversation_attachments
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_conversation_attachments_update AFTER UPDATE ON conversation_attachments WHEN NEW.conversation_id IS NOT OLD.conversation_id OR NEW.source_id IS NOT OLD.source_id OR NEW.removed_at IS NOT OLD.removed_at
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_conversation_attachments_delete AFTER DELETE ON conversation_attachments
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_project_sources_insert AFTER INSERT ON project_sources
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_project_sources_update AFTER UPDATE ON project_sources WHEN NEW.project_id IS NOT OLD.project_id OR NEW.item_type IS NOT OLD.item_type OR NEW.item_id IS NOT OLD.item_id OR NEW.origin IS NOT OLD.origin
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_project_sources_delete AFTER DELETE ON project_sources
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_messages_insert AFTER INSERT ON messages WHEN NEW.context IS NOT NULL
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_messages_update AFTER UPDATE ON messages WHEN (NEW.context IS NOT NULL OR OLD.context IS NOT NULL) AND (NEW.conversation_id IS NOT OLD.conversation_id OR NEW.context IS NOT OLD.context)
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_messages_delete AFTER DELETE ON messages WHEN OLD.context IS NOT NULL
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_settings_insert AFTER INSERT ON settings WHEN NEW.key='ai'
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_settings_update AFTER UPDATE ON settings WHEN (NEW.key='ai' OR OLD.key='ai') AND (NEW.key IS NOT OLD.key OR NEW.value IS NOT OLD.value)
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_settings_delete AFTER DELETE ON settings WHEN OLD.key='ai'
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_providers_insert AFTER INSERT ON providers
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_providers_update AFTER UPDATE ON providers WHEN NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.base_url IS NOT OLD.base_url OR NEW.enabled IS NOT OLD.enabled OR NEW.deleted_at IS NOT OLD.deleted_at
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_providers_delete AFTER DELETE ON providers
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
