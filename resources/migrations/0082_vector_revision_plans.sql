CREATE TABLE `vector_revision_plans` (
	`physical_index_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`projection_index_id` text NOT NULL,
	`state` text NOT NULL,
	PRIMARY KEY(`physical_index_id`, `revision_id`),
	FOREIGN KEY (`physical_index_id`) REFERENCES `vector_index_catalog`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`projection_index_id`) REFERENCES `vector_index_catalog`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "vector_revision_plans_state" CHECK("vector_revision_plans"."state" IN ('projected', 'restricted'))
);
--> statement-breakpoint
ALTER TABLE `retrieval_projections` ADD `projection_index_id` text REFERENCES vector_index_catalog(id);
--> statement-breakpoint
CREATE TRIGGER vector_revision_plans_binding BEFORE INSERT ON vector_revision_plans
WHEN NOT EXISTS (
  SELECT 1 FROM vector_index_catalog target JOIN vector_index_catalog origin ON origin.id=NEW.projection_index_id
  WHERE target.id=NEW.physical_index_id AND target.state='building'
    AND target.embedding_profile_id=origin.embedding_profile_id
    AND (origin.id=target.id OR EXISTS (
      SELECT 1 FROM vector_revision_plans p WHERE p.physical_index_id=origin.id
        AND p.projection_index_id=origin.id AND p.revision_id=NEW.revision_id AND p.state=NEW.state))
) BEGIN SELECT RAISE(ABORT,'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER vector_revision_plans_immutable BEFORE UPDATE ON vector_revision_plans
BEGIN SELECT RAISE(ABORT,'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER vector_revision_plans_retain_identity BEFORE DELETE ON vector_revision_plans
BEGIN SELECT RAISE(ABORT,'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_projections_index_plan BEFORE INSERT ON retrieval_projections
WHEN NEW.projection_index_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM vector_revision_plans p JOIN vector_index_catalog v ON v.id=p.physical_index_id
  WHERE p.physical_index_id=NEW.projection_index_id AND p.projection_index_id=v.id
    AND p.revision_id=NEW.revision_id AND p.state='projected'
    AND v.state='building' AND v.embedding_profile_id=NEW.embedding_profile_id
) BEGIN SELECT RAISE(ABORT,'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_projections_index_plan_immutable BEFORE UPDATE OF projection_index_id ON retrieval_projections
WHEN NEW.projection_index_id IS NOT OLD.projection_index_id
BEGIN SELECT RAISE(ABORT,'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER index_revision_entries_projection_plan BEFORE INSERT ON index_revision_entries
WHEN EXISTS (
  SELECT 1 FROM retrieval_projections p
  LEFT JOIN vector_revision_plans plan ON plan.physical_index_id=NEW.physical_index_id AND plan.revision_id=p.revision_id
  WHERE p.id=NEW.projection_id AND p.projection_index_id IS NOT plan.projection_index_id
) BEGIN SELECT RAISE(ABORT,'RAG_STORAGE_INVARIANT'); END;
