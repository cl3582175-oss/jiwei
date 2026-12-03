-- Reuse the durable authorization epoch for frozen-label lifecycle changes.
-- No new calibration truth/permission store and no body or source rewrite.
CREATE TRIGGER access_policy_eval_datasets_lifecycle AFTER UPDATE OF deleted_at ON eval_datasets
WHEN NEW.deleted_at IS NOT OLD.deleted_at AND EXISTS(SELECT 1 FROM eval_dataset_versions WHERE dataset_id=OLD.id AND frozen_at IS NOT NULL)
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_eval_datasets_replace BEFORE INSERT ON eval_datasets
WHEN EXISTS(SELECT 1 FROM eval_datasets d JOIN eval_dataset_versions v ON v.dataset_id=d.id WHERE d.id=NEW.id AND v.frozen_at IS NOT NULL)
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_eval_versions_replace BEFORE INSERT ON eval_dataset_versions
WHEN EXISTS(SELECT 1 FROM eval_dataset_versions WHERE id=NEW.id AND frozen_at IS NOT NULL)
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_eval_cases_lifecycle AFTER UPDATE OF availability ON eval_cases
WHEN NEW.availability IS NOT OLD.availability AND EXISTS(SELECT 1 FROM eval_dataset_versions WHERE id=OLD.version_id AND frozen_at IS NOT NULL)
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
CREATE TRIGGER access_policy_eval_atoms_lifecycle AFTER UPDATE OF availability ON eval_evidence_atoms
WHEN NEW.availability IS NOT OLD.availability AND EXISTS(SELECT 1 FROM eval_dataset_versions WHERE id=OLD.dataset_version_id AND frozen_at IS NOT NULL)
BEGIN UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1; END;
--> statement-breakpoint
-- Existing in-flight readers cannot carry a pre-migration lease into these rules.
UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1;
