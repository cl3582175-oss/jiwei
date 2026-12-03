CREATE TABLE `source_observation_epochs` (
	`root_type` text NOT NULL,
	`root_id` text NOT NULL,
	`epoch` integer NOT NULL,
	PRIMARY KEY(`root_type`, `root_id`),
	CONSTRAINT "source_observation_root_type" CHECK("source_observation_epochs"."root_type" IN ('source','note','asset')),
	CONSTRAINT "source_observation_epoch_safe" CHECK(typeof("source_observation_epochs"."epoch")='integer' AND "source_observation_epochs"."epoch" BETWEEN 0 AND 9007199254740991)
);

--> statement-breakpoint
-- Existing observations begin at epoch zero. Missing keys also denote zero until first mutation.
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT target_type,target_id,0 FROM annotations WHERE target_type IN ('source','note')
UNION SELECT 'source',source_id,0 FROM source_pages
UNION SELECT 'source',source_id,0 FROM source_segments
UNION SELECT 'asset',asset_id,0 FROM asset_texts;
--> statement-breakpoint
CREATE TRIGGER observation_epoch_no_delete BEFORE DELETE ON source_observation_epochs
BEGIN SELECT RAISE(ABORT,'OBSERVATION_EPOCH_TOMBSTONE'); END;
--> statement-breakpoint
CREATE TRIGGER observation_epoch_monotonic BEFORE UPDATE ON source_observation_epochs
WHEN NEW.root_type IS NOT OLD.root_type OR NEW.root_id IS NOT OLD.root_id OR NEW.epoch != OLD.epoch+1
BEGIN SELECT RAISE(ABORT,'OBSERVATION_EPOCH_NON_MONOTONIC'); END;
--> statement-breakpoint
CREATE TRIGGER observation_epoch_no_replace BEFORE INSERT ON source_observation_epochs
WHEN EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type=NEW.root_type AND root_id=NEW.root_id)
BEGIN SELECT RAISE(ABORT,'OBSERVATION_EPOCH_REPLACE'); END;
--> statement-breakpoint
CREATE TRIGGER observation_annotations_insert AFTER INSERT ON annotations
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type=NEW.target_type AND root_id=NEW.target_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT NEW.target_type,NEW.target_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type=NEW.target_type AND root_id=NEW.target_id);
END;
--> statement-breakpoint
CREATE TRIGGER observation_annotations_update AFTER UPDATE ON annotations
WHEN NEW."id" IS NOT OLD."id" OR NEW."target_type" IS NOT OLD."target_type" OR NEW."target_id" IS NOT OLD."target_id" OR NEW."selector" IS NOT OLD."selector" OR NEW."motivation" IS NOT OLD."motivation" OR NEW."body" IS NOT OLD."body" OR NEW."color" IS NOT OLD."color" OR NEW."created_at" IS NOT OLD."created_at" OR NEW."updated_at" IS NOT OLD."updated_at" OR NEW."deleted_at" IS NOT OLD."deleted_at"
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type=NEW.target_type AND root_id=NEW.target_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT NEW.target_type,NEW.target_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type=NEW.target_type AND root_id=NEW.target_id);
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type=OLD.target_type AND root_id=OLD.target_id AND (OLD.target_type IS NOT NEW.target_type OR OLD.target_id IS NOT NEW.target_id);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT OLD.target_type,OLD.target_id,1 WHERE (OLD.target_type IS NOT NEW.target_type OR OLD.target_id IS NOT NEW.target_id) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type=OLD.target_type AND root_id=OLD.target_id);
END;
--> statement-breakpoint
CREATE TRIGGER observation_annotations_delete AFTER DELETE ON annotations
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type=OLD.target_type AND root_id=OLD.target_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT OLD.target_type,OLD.target_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type=OLD.target_type AND root_id=OLD.target_id);
END;
--> statement-breakpoint
-- REPLACE may suppress SQLite delete triggers when recursive_triggers is off.
CREATE TRIGGER observation_annotations_replace BEFORE INSERT ON annotations
WHEN EXISTS(SELECT 1 FROM annotations WHERE id=NEW.id AND (target_type IS NOT NEW.target_type OR target_id IS NOT NEW.target_id))
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE (root_type,root_id) IN
(SELECT target_type,target_id FROM annotations WHERE id=NEW.id);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT target_type,target_id,1 FROM annotations AS previous WHERE id=NEW.id
AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type=previous.target_type AND root_id=previous.target_id);
END;
--> statement-breakpoint
CREATE TRIGGER observation_source_pages_insert AFTER INSERT ON source_pages
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=NEW.source_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'source',NEW.source_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='source' AND root_id=NEW.source_id);
END;
--> statement-breakpoint
CREATE TRIGGER observation_source_pages_update AFTER UPDATE ON source_pages
WHEN NEW."source_id" IS NOT OLD."source_id" OR NEW."page" IS NOT OLD."page" OR NEW."need" IS NOT OLD."need" OR NEW."status" IS NOT OLD."status" OR NEW."engine" IS NOT OLD."engine" OR NEW."text" IS NOT OLD."text" OR NEW."blocks" IS NOT OLD."blocks" OR NEW."error" IS NOT OLD."error" OR NEW."updated_at" IS NOT OLD."updated_at"
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=NEW.source_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'source',NEW.source_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='source' AND root_id=NEW.source_id);
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=OLD.source_id AND ('source' IS NOT 'source' OR OLD.source_id IS NOT NEW.source_id);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'source',OLD.source_id,1 WHERE ('source' IS NOT 'source' OR OLD.source_id IS NOT NEW.source_id) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='source' AND root_id=OLD.source_id);
END;
--> statement-breakpoint
CREATE TRIGGER observation_source_pages_delete AFTER DELETE ON source_pages
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=OLD.source_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'source',OLD.source_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='source' AND root_id=OLD.source_id);
END;
--> statement-breakpoint
CREATE TRIGGER observation_source_segments_insert AFTER INSERT ON source_segments
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=NEW.source_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'source',NEW.source_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='source' AND root_id=NEW.source_id);
END;
--> statement-breakpoint
CREATE TRIGGER observation_source_segments_update AFTER UPDATE ON source_segments
WHEN NEW."id" IS NOT OLD."id" OR NEW."source_id" IS NOT OLD."source_id" OR NEW."ordinal" IS NOT OLD."ordinal" OR NEW."kind" IS NOT OLD."kind" OR NEW."locator" IS NOT OLD."locator" OR NEW."text" IS NOT OLD."text" OR NEW."heading" IS NOT OLD."heading" OR NEW."hash" IS NOT OLD."hash" OR NEW."created_at" IS NOT OLD."created_at" OR NEW."updated_at" IS NOT OLD."updated_at"
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=NEW.source_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'source',NEW.source_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='source' AND root_id=NEW.source_id);
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=OLD.source_id AND ('source' IS NOT 'source' OR OLD.source_id IS NOT NEW.source_id);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'source',OLD.source_id,1 WHERE ('source' IS NOT 'source' OR OLD.source_id IS NOT NEW.source_id) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='source' AND root_id=OLD.source_id);
END;
--> statement-breakpoint
CREATE TRIGGER observation_source_segments_delete AFTER DELETE ON source_segments
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=OLD.source_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'source',OLD.source_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='source' AND root_id=OLD.source_id);
END;
--> statement-breakpoint
-- REPLACE may suppress SQLite delete triggers when recursive_triggers is off.
CREATE TRIGGER observation_source_segments_replace BEFORE INSERT ON source_segments
WHEN EXISTS(SELECT 1 FROM source_segments WHERE id=NEW.id AND ('source' IS NOT 'source' OR source_id IS NOT NEW.source_id))
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE (root_type,root_id) IN
(SELECT 'source',source_id FROM source_segments WHERE id=NEW.id);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'source',source_id,1 FROM source_segments AS previous WHERE id=NEW.id
AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='source' AND root_id=previous.source_id);
END;
--> statement-breakpoint
CREATE TRIGGER observation_asset_texts_insert AFTER INSERT ON asset_texts
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='asset' AND root_id=NEW.asset_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'asset',NEW.asset_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='asset' AND root_id=NEW.asset_id);
END;
--> statement-breakpoint
CREATE TRIGGER observation_asset_texts_update AFTER UPDATE ON asset_texts
WHEN NEW."asset_id" IS NOT OLD."asset_id" OR NEW."text" IS NOT OLD."text" OR NEW."engine" IS NOT OLD."engine" OR NEW."updated_at" IS NOT OLD."updated_at"
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='asset' AND root_id=NEW.asset_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'asset',NEW.asset_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='asset' AND root_id=NEW.asset_id);
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='asset' AND root_id=OLD.asset_id AND ('asset' IS NOT 'asset' OR OLD.asset_id IS NOT NEW.asset_id);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'asset',OLD.asset_id,1 WHERE ('asset' IS NOT 'asset' OR OLD.asset_id IS NOT NEW.asset_id) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='asset' AND root_id=OLD.asset_id);
END;
--> statement-breakpoint
CREATE TRIGGER observation_asset_texts_delete AFTER DELETE ON asset_texts
BEGIN
UPDATE source_observation_epochs SET epoch=epoch+1 WHERE root_type='asset' AND root_id=OLD.asset_id AND (1);
INSERT INTO source_observation_epochs(root_type,root_id,epoch)
SELECT 'asset',OLD.asset_id,1 WHERE (1) AND NOT EXISTS(SELECT 1 FROM source_observation_epochs WHERE root_type='asset' AND root_id=OLD.asset_id);
END;
