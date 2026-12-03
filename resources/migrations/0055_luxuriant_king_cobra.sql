ALTER TABLE `source_pages` ADD `input_frame` text;
--> statement-breakpoint
DROP TRIGGER observation_source_pages_update;
--> statement-breakpoint
CREATE TRIGGER observation_source_pages_update AFTER UPDATE ON source_pages
WHEN NEW."input_frame" IS NOT OLD."input_frame" OR NEW."source_id" IS NOT OLD."source_id" OR NEW."page" IS NOT OLD."page" OR NEW."need" IS NOT OLD."need" OR NEW."status" IS NOT OLD."status" OR NEW."engine" IS NOT OLD."engine" OR NEW."text" IS NOT OLD."text" OR NEW."blocks" IS NOT OLD."blocks" OR NEW."error" IS NOT OLD."error" OR NEW."updated_at" IS NOT OLD."updated_at"
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=NEW.source_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'source',NEW.source_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='source' AND root_id=NEW.source_id);
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=OLD.source_id AND ('source' IS NOT 'source' OR OLD.source_id IS NOT NEW.source_id);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'source',OLD.source_id,1 WHERE ('source' IS NOT 'source' OR OLD.source_id IS NOT NEW.source_id) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='source' AND root_id=OLD.source_id);
END;
