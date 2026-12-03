ALTER TABLE `index_publications` ADD `idempotency_key_hash` text;--> statement-breakpoint
ALTER TABLE `index_candidate_decisions` ADD `idempotency_key_hash` text;--> statement-breakpoint
CREATE UNIQUE INDEX `index_publications_idempotency` ON `index_publications` (`actor`,`idempotency_key_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `index_candidate_decisions_idempotency` ON `index_candidate_decisions` (`actor`,`idempotency_key_hash`);--> statement-breakpoint
CREATE TRIGGER index_publications_idempotency_immutable BEFORE UPDATE ON index_publications
WHEN NEW.idempotency_key_hash IS NOT OLD.idempotency_key_hash
BEGIN SELECT RAISE(ABORT,'PUBLICATION_IDEMPOTENCY_IMMUTABLE'); END;--> statement-breakpoint
CREATE TRIGGER index_candidate_decisions_idempotency_immutable BEFORE UPDATE ON index_candidate_decisions
WHEN NEW.idempotency_key_hash IS NOT OLD.idempotency_key_hash
BEGIN SELECT RAISE(ABORT,'PUBLICATION_IDEMPOTENCY_IMMUTABLE'); END;--> statement-breakpoint
CREATE TRIGGER index_publications_idempotency_insert BEFORE INSERT ON index_publications
WHEN (NEW.idempotency_key_hash IS NOT NULL AND (length(NEW.idempotency_key_hash)!=64 OR NEW.idempotency_key_hash GLOB '*[^0-9a-f]*'))
 OR EXISTS(SELECT 1 FROM index_publications p WHERE p.id=NEW.id
   OR (NEW.idempotency_key_hash IS NOT NULL AND p.actor=NEW.actor AND p.idempotency_key_hash=NEW.idempotency_key_hash))
BEGIN SELECT RAISE(ABORT,'PUBLICATION_IDEMPOTENCY_CONFLICT'); END;--> statement-breakpoint
CREATE TRIGGER index_candidate_decisions_idempotency_insert BEFORE INSERT ON index_candidate_decisions
WHEN (NEW.idempotency_key_hash IS NOT NULL AND (length(NEW.idempotency_key_hash)!=64 OR NEW.idempotency_key_hash GLOB '*[^0-9a-f]*'))
 OR EXISTS(SELECT 1 FROM index_candidate_decisions p WHERE p.id=NEW.id
   OR (NEW.idempotency_key_hash IS NOT NULL AND p.actor=NEW.actor AND p.idempotency_key_hash=NEW.idempotency_key_hash))
BEGIN SELECT RAISE(ABORT,'PUBLICATION_IDEMPOTENCY_CONFLICT'); END;
