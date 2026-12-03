CREATE TABLE `independent_media_references` (
	`id` text PRIMARY KEY NOT NULL,
	`root_id` text NOT NULL,
	`original_hash` text NOT NULL,
	`range_start_ms` real NOT NULL,
	`range_end_ms` real NOT NULL,
	`request_hash` text NOT NULL,
	`content_hash` text NOT NULL,
	`transcript_hash` text NOT NULL,
	`author_ref` text NOT NULL,
	`confirmed_at` integer NOT NULL,
	`original_binding` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`body_payload_id` text,
	`availability` text NOT NULL,
	FOREIGN KEY (`body_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `independent_media_references_root` ON `independent_media_references` (`root_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `independent_media_references_current` ON `independent_media_references` (`root_id`,`original_hash`) WHERE "independent_media_references"."availability"='available';
--> statement-breakpoint
CREATE TRIGGER independent_media_reference_values BEFORE INSERT ON independent_media_references
WHEN length(NEW.id)<>36 OR length(replace(NEW.id,'-',''))<>32 OR replace(NEW.id,'-','') GLOB '*[^0-9a-f]*'
 OR substr(NEW.id,9,1)<>'-' OR substr(NEW.id,14,2)<>'-7' OR substr(NEW.id,19,1)<>'-' OR substr(NEW.id,24,1)<>'-'
 OR substr(NEW.id,20,1) NOT IN ('8','9','a','b') OR length(NEW.root_id)=0
 OR length(trim(NEW.author_ref)) NOT BETWEEN 1 AND 128
 OR typeof(NEW.confirmed_at)<>'integer' OR NEW.confirmed_at NOT BETWEEN 1 AND 9007199254740991
 OR NEW.range_start_ms<>0 OR NEW.range_end_ms<=0 OR NEW.range_end_ms>9007199254740991
 OR length(NEW.original_hash)<>64 OR NEW.original_hash GLOB '*[^0-9a-f]*'
 OR length(NEW.request_hash)<>64 OR NEW.request_hash GLOB '*[^0-9a-f]*'
 OR length(NEW.content_hash)<>64 OR NEW.content_hash GLOB '*[^0-9a-f]*'
 OR length(NEW.transcript_hash)<>64 OR NEW.transcript_hash GLOB '*[^0-9a-f]*'
 OR NEW.availability NOT IN ('available','unavailable')
 OR (NEW.availability='unavailable' AND NEW.body_payload_id IS NOT NULL)
 OR NEW.payload_scope_key<>json_array('source',NEW.root_id,json_array('source',NEW.root_id,NULL)||'')
 OR NOT CASE WHEN json_valid(NEW.original_binding) THEN COALESCE(
   json_type(NEW.original_binding,'$.proof.root.vaultId')='text'
   AND length(json_extract(NEW.original_binding,'$.proof.root.vaultId'))>0
   AND json_extract(NEW.original_binding,'$.proof.root.entityType')='source'
   AND json_extract(NEW.original_binding,'$.proof.root.entityId')=NEW.root_id
   AND json_extract(NEW.original_binding,'$.proof.snapshotHash')=NEW.original_hash
   AND json_type(NEW.original_binding,'$.proof.sourceEpoch')='integer'
   AND json_extract(NEW.original_binding,'$.proof.sourceEpoch') BETWEEN 0 AND 9007199254740991
   AND length(json_extract(NEW.original_binding,'$.proof.inputHash'))=64
   AND json_extract(NEW.original_binding,'$.proof.inputHash') NOT GLOB '*[^0-9a-f]*'
   AND json_type(NEW.original_binding,'$.assetIdentity')='text'
   AND length(json_extract(NEW.original_binding,'$.assetIdentity'))>0,0) ELSE 0 END
 OR (NEW.availability='available' AND NOT EXISTS(
   SELECT 1 FROM derived_payloads d JOIN sources s ON s.id=NEW.root_id
   WHERE d.id=NEW.body_payload_id AND d.scope_key=NEW.payload_scope_key AND d.content_hash=NEW.content_hash
   AND d.content_hash=rag_sha256(d.bytes) AND length(d.bytes)<=3145728
   AND s.asset_id=NEW.original_hash AND s.deleted_at IS NULL AND s.space='library' AND s.ai_excluded=0
   AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) THEN COALESCE(
     json_extract(CAST(d.bytes AS TEXT),'$.schemaVersion')='independent-human-media-reference-v1'
     AND json_extract(CAST(d.bytes AS TEXT),'$.referenceId')=NEW.id
     AND json_extract(CAST(d.bytes AS TEXT),'$.ref.vaultId')=json_extract(NEW.original_binding,'$.proof.root.vaultId')
     AND json_extract(CAST(d.bytes AS TEXT),'$.ref.entityType')='source'
     AND json_extract(CAST(d.bytes AS TEXT),'$.ref.entityId')=NEW.root_id
     AND json_extract(CAST(d.bytes AS TEXT),'$.format')='wav'
     AND json_extract(CAST(d.bytes AS TEXT),'$.coverage')='full_source'
     AND json_extract(CAST(d.bytes AS TEXT),'$.originalHash')=NEW.original_hash
     AND json_extract(CAST(d.bytes AS TEXT),'$.range.startMs')=NEW.range_start_ms
     AND json_extract(CAST(d.bytes AS TEXT),'$.range.endMs')=NEW.range_end_ms
     AND json_extract(CAST(d.bytes AS TEXT),'$.transcriptHash')=NEW.transcript_hash
     AND rag_sha256(json_extract(CAST(d.bytes AS TEXT),'$.transcript'))=NEW.transcript_hash
     AND length(trim(json_extract(CAST(d.bytes AS TEXT),'$.transcript'))) BETWEEN 1 AND 1000000
     AND length(CAST(json_extract(CAST(d.bytes AS TEXT),'$.transcript') AS BLOB))<=2097152
     AND json_extract(CAST(d.bytes AS TEXT),'$.humanOrigin.authorRef')=NEW.author_ref
     AND json_extract(CAST(d.bytes AS TEXT),'$.humanOrigin.confirmedAt')=NEW.confirmed_at
     AND length(trim(json_extract(CAST(d.bytes AS TEXT),'$.humanOrigin.basis'))) BETWEEN 1 AND 8000,0)
   ELSE 0 END))
BEGIN SELECT RAISE(ABORT,'INDEPENDENT_MEDIA_REFERENCE_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER independent_media_reference_immutable BEFORE UPDATE ON independent_media_references
WHEN NEW.id IS NOT OLD.id OR NEW.root_id IS NOT OLD.root_id OR NEW.original_hash IS NOT OLD.original_hash
 OR NEW.range_start_ms IS NOT OLD.range_start_ms OR NEW.range_end_ms IS NOT OLD.range_end_ms
 OR NEW.request_hash IS NOT OLD.request_hash OR NEW.content_hash IS NOT OLD.content_hash OR NEW.transcript_hash IS NOT OLD.transcript_hash
 OR NEW.author_ref IS NOT OLD.author_ref OR NEW.confirmed_at IS NOT OLD.confirmed_at OR NEW.original_binding IS NOT OLD.original_binding
 OR NEW.payload_scope_key IS NOT OLD.payload_scope_key
 OR (NEW.body_payload_id IS NOT OLD.body_payload_id AND NEW.body_payload_id IS NOT NULL)
 OR NEW.availability NOT IN ('available','unavailable')
 OR (NEW.availability IS NOT OLD.availability AND NEW.availability<>'unavailable')
 OR (NEW.availability='unavailable' AND NEW.body_payload_id IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'INDEPENDENT_MEDIA_REFERENCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER independent_media_reference_payload_detached AFTER UPDATE OF body_payload_id ON independent_media_references
WHEN NEW.body_payload_id IS NULL AND NEW.availability='available'
BEGIN UPDATE independent_media_references SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER independent_media_reference_no_delete BEFORE DELETE ON independent_media_references
BEGIN SELECT RAISE(ABORT,'INDEPENDENT_MEDIA_REFERENCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER independent_media_references_payload_owner_insert BEFORE INSERT ON independent_media_references
WHEN NEW.body_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads d
 WHERE d.id=NEW.body_payload_id AND d.scope_key=NEW.payload_scope_key AND d.content_hash=NEW.content_hash
 AND NEW.payload_scope_key=json_array('source',NEW.root_id,json_array('source',NEW.root_id,NULL)||''))
BEGIN SELECT RAISE(ABORT,'RAG_PAYLOAD_OWNER_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER independent_media_references_payload_owner_update BEFORE UPDATE OF body_payload_id,payload_scope_key,content_hash ON independent_media_references
WHEN NEW.body_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads d
 WHERE d.id=NEW.body_payload_id AND d.scope_key=NEW.payload_scope_key AND d.content_hash=NEW.content_hash
 AND NEW.payload_scope_key=json_array('source',NEW.root_id,json_array('source',NEW.root_id,NULL)||''))
BEGIN SELECT RAISE(ABORT,'RAG_PAYLOAD_OWNER_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER independent_media_references_payload_scope_immutable BEFORE UPDATE OF payload_scope_key ON independent_media_references
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'RAG_PAYLOAD_OWNER_MISMATCH'); END;
