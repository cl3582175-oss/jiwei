CREATE TABLE source_input_epochs (
 root_type TEXT NOT NULL CONSTRAINT source_input_root_type CHECK(root_type IN ('source','note')), root_id TEXT NOT NULL,
 epoch INTEGER NOT NULL CONSTRAINT source_input_epoch_safe CHECK(typeof(epoch)='integer' AND epoch BETWEEN 0 AND 9007199254740991),
 PRIMARY KEY(root_type,root_id)
);
--> statement-breakpoint
INSERT INTO source_input_epochs SELECT 'source',id,0 FROM sources;
--> statement-breakpoint
INSERT INTO source_input_epochs SELECT 'note',id,0 FROM notes;
--> statement-breakpoint
CREATE TRIGGER source_epoch_no_delete BEFORE DELETE ON source_input_epochs BEGIN SELECT RAISE(ABORT,'SOURCE_EPOCH_TOMBSTONE'); END;
--> statement-breakpoint
CREATE TRIGGER source_epoch_monotonic BEFORE UPDATE ON source_input_epochs WHEN NEW.root_type IS NOT OLD.root_type OR NEW.root_id IS NOT OLD.root_id OR NEW.epoch != OLD.epoch+1 BEGIN SELECT RAISE(ABORT,'SOURCE_EPOCH_NON_MONOTONIC'); END;
--> statement-breakpoint
CREATE TRIGGER source_input_sources_insert AFTER INSERT ON sources BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=NEW.id; INSERT INTO source_input_epochs(root_type,root_id,epoch) SELECT 'source',NEW.id,1 WHERE NOT EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type='source' AND root_id=NEW.id); END;
--> statement-breakpoint
CREATE TRIGGER source_input_sources_update AFTER UPDATE ON sources WHEN NEW."id" IS NOT OLD."id" OR NEW."asset_id" IS NOT OLD."asset_id" OR NEW."url" IS NOT OLD."url" OR NEW."original_name" IS NOT OLD."original_name" OR NEW."title" IS NOT OLD."title" OR NEW."deleted_at" IS NOT OLD."deleted_at" OR NEW."kind" IS NOT OLD."kind" OR NEW."space" IS NOT OLD."space" BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=NEW.id; INSERT INTO source_input_epochs(root_type,root_id,epoch) SELECT 'source',NEW.id,1 WHERE NOT EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type='source' AND root_id=NEW.id); UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=OLD.id AND OLD.id IS NOT NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER source_input_sources_delete AFTER DELETE ON sources BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id=OLD.id; INSERT INTO source_input_epochs(root_type,root_id,epoch) SELECT 'source',OLD.id,1 WHERE NOT EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type='source' AND root_id=OLD.id); END;
--> statement-breakpoint
CREATE TRIGGER source_input_notes_insert AFTER INSERT ON notes BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='note' AND root_id=NEW.id; INSERT INTO source_input_epochs(root_type,root_id,epoch) SELECT 'note',NEW.id,1 WHERE NOT EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type='note' AND root_id=NEW.id); END;
--> statement-breakpoint
CREATE TRIGGER source_input_notes_update AFTER UPDATE ON notes WHEN NEW."id" IS NOT OLD."id" OR NEW."title" IS NOT OLD."title" OR NEW."deleted_at" IS NOT OLD."deleted_at" BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='note' AND root_id=NEW.id; INSERT INTO source_input_epochs(root_type,root_id,epoch) SELECT 'note',NEW.id,1 WHERE NOT EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type='note' AND root_id=NEW.id); UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='note' AND root_id=OLD.id AND OLD.id IS NOT NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER source_input_notes_delete AFTER DELETE ON notes BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='note' AND root_id=OLD.id; INSERT INTO source_input_epochs(root_type,root_id,epoch) SELECT 'note',OLD.id,1 WHERE NOT EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type='note' AND root_id=OLD.id); END;
--> statement-breakpoint
CREATE TRIGGER source_input_note_docs_insert AFTER INSERT ON note_docs BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='note' AND root_id=NEW.note_id; INSERT INTO source_input_epochs(root_type,root_id,epoch) SELECT 'note',NEW.note_id,1 WHERE NOT EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type='note' AND root_id=NEW.note_id); END;
--> statement-breakpoint
CREATE TRIGGER source_input_note_docs_update AFTER UPDATE ON note_docs WHEN NEW."note_id" IS NOT OLD."note_id" OR NEW."state" IS NOT OLD."state" BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='note' AND root_id=NEW.note_id; INSERT INTO source_input_epochs(root_type,root_id,epoch) SELECT 'note',NEW.note_id,1 WHERE NOT EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type='note' AND root_id=NEW.note_id); UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='note' AND root_id=OLD.note_id AND OLD.note_id IS NOT NEW.note_id; END;
--> statement-breakpoint
CREATE TRIGGER source_input_note_docs_delete AFTER DELETE ON note_docs BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='note' AND root_id=OLD.note_id; INSERT INTO source_input_epochs(root_type,root_id,epoch) SELECT 'note',OLD.note_id,1 WHERE NOT EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type='note' AND root_id=OLD.note_id); END;
--> statement-breakpoint
CREATE TRIGGER source_input_note_updates_insert AFTER INSERT ON note_updates BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='note' AND root_id=NEW.note_id; INSERT INTO source_input_epochs(root_type,root_id,epoch) SELECT 'note',NEW.note_id,1 WHERE NOT EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type='note' AND root_id=NEW.note_id); END;
--> statement-breakpoint
CREATE TRIGGER source_input_note_updates_update AFTER UPDATE ON note_updates WHEN NEW."note_id" IS NOT OLD."note_id" OR NEW."update" IS NOT OLD."update" BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='note' AND root_id=NEW.note_id; INSERT INTO source_input_epochs(root_type,root_id,epoch) SELECT 'note',NEW.note_id,1 WHERE NOT EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type='note' AND root_id=NEW.note_id); UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='note' AND root_id=OLD.note_id AND OLD.note_id IS NOT NEW.note_id; END;
--> statement-breakpoint
CREATE TRIGGER source_input_note_updates_delete AFTER DELETE ON note_updates BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='note' AND root_id=OLD.note_id; INSERT INTO source_input_epochs(root_type,root_id,epoch) SELECT 'note',OLD.note_id,1 WHERE NOT EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type='note' AND root_id=OLD.note_id); END;
--> statement-breakpoint
CREATE TABLE processing_recipes (id TEXT PRIMARY KEY NOT NULL, config TEXT NOT NULL CONSTRAINT processing_recipe_json CHECK(json_valid(config)), config_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE processing_recipe_selection (selector TEXT PRIMARY KEY NOT NULL, recipe_id TEXT NOT NULL REFERENCES processing_recipes(id), revision INTEGER NOT NULL CONSTRAINT processing_recipe_revision_safe CHECK(typeof(revision)='integer' AND revision BETWEEN 1 AND 9007199254740991));
--> statement-breakpoint
CREATE TRIGGER recipe_immutable_update BEFORE UPDATE ON processing_recipes BEGIN SELECT RAISE(ABORT,'RECIPE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER recipe_immutable_delete BEFORE DELETE ON processing_recipes BEGIN SELECT RAISE(ABORT,'RECIPE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER recipe_selection_monotonic BEFORE UPDATE ON processing_recipe_selection WHEN NEW.selector IS NOT OLD.selector OR NEW.revision != OLD.revision+1 BEGIN SELECT RAISE(ABORT,'RECIPE_SELECTION_NON_MONOTONIC'); END;
--> statement-breakpoint
CREATE TRIGGER recipe_selection_no_delete BEFORE DELETE ON processing_recipe_selection BEGIN SELECT RAISE(ABORT,'RECIPE_SELECTION_TOMBSTONE'); END;
--> statement-breakpoint
CREATE TABLE job_input_proofs (job_id TEXT PRIMARY KEY NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, generation TEXT NOT NULL, payload_hash TEXT NOT NULL, proof TEXT NOT NULL CONSTRAINT job_input_proof_json CHECK(json_valid(proof)));
--> statement-breakpoint
CREATE TRIGGER source_epoch_no_replace BEFORE INSERT ON source_input_epochs WHEN EXISTS(SELECT 1 FROM source_input_epochs WHERE root_type=NEW.root_type AND root_id=NEW.root_id) BEGIN SELECT RAISE(ABORT,'SOURCE_EPOCH_REPLACE'); END;
--> statement-breakpoint
CREATE TRIGGER recipe_no_replace BEFORE INSERT ON processing_recipes WHEN EXISTS(SELECT 1 FROM processing_recipes WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'RECIPE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER source_asset_input_update AFTER UPDATE ON assets WHEN NEW.id IS NOT OLD.id OR NEW.ext IS NOT OLD.ext OR NEW.size IS NOT OLD.size BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id IN (SELECT id FROM sources WHERE asset_id IN (OLD.id,NEW.id)); END;
--> statement-breakpoint
CREATE TRIGGER source_asset_input_delete AFTER DELETE ON assets BEGIN UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id IN (SELECT id FROM sources WHERE asset_id=OLD.id); END;
--> statement-breakpoint
CREATE TRIGGER recipe_selection_no_replace BEFORE INSERT ON processing_recipe_selection WHEN EXISTS(SELECT 1 FROM processing_recipe_selection WHERE selector=NEW.selector) BEGIN SELECT RAISE(ABORT,'RECIPE_SELECTION_REPLACE'); END;
--> statement-breakpoint
CREATE TABLE manifest_retry_links (manifest_id TEXT PRIMARY KEY NOT NULL REFERENCES index_manifests(id), previous_manifest_id TEXT NOT NULL REFERENCES index_manifests(id), CONSTRAINT manifest_retry_distinct CHECK(manifest_id != previous_manifest_id));
--> statement-breakpoint
CREATE TRIGGER manifest_retry_link_update BEFORE UPDATE ON manifest_retry_links BEGIN SELECT RAISE(ABORT,'RETRY_LINK_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_retry_link_delete BEFORE DELETE ON manifest_retry_links BEGIN SELECT RAISE(ABORT,'RETRY_LINK_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER manifest_retry_link_insert BEFORE INSERT ON manifest_retry_links WHEN NOT EXISTS(SELECT 1 FROM index_manifests WHERE id=NEW.previous_manifest_id AND state IN ('failed','canceled','rejected')) OR EXISTS(SELECT 1 FROM manifest_retry_links WHERE manifest_id=NEW.manifest_id) BEGIN SELECT RAISE(ABORT,'TERMINAL_RETRY_REQUIRED'); END;
--> statement-breakpoint
CREATE TABLE job_input_requests (sequence INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL CONSTRAINT job_input_request_safe CHECK(sequence BETWEEN 1 AND 9007199254740991), job_id TEXT NOT NULL, dedupe_key TEXT);
--> statement-breakpoint
INSERT INTO job_input_requests(job_id,dedupe_key) SELECT id,dedupe_key FROM jobs ORDER BY created_at,id;
--> statement-breakpoint
CREATE INDEX job_input_requests_dedupe ON job_input_requests(dedupe_key,sequence);
--> statement-breakpoint
CREATE UNIQUE INDEX job_input_requests_job_id_unique ON job_input_requests(job_id);
