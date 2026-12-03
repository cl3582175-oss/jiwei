-- Event observations start at collection time. This migration never backfills
-- current disk/quality values into historical timestamps.
CREATE TABLE quality_trend_snapshots (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL CHECK(sequence BETWEEN 1 AND 9007199254740991),
  id TEXT NOT NULL,
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 128),
  sample_key TEXT NOT NULL CHECK(length(sample_key) BETWEEN 1 AND 400),
  captured_at INTEGER NOT NULL CHECK(captured_at BETWEEN 0 AND 9007199254740991),
  window_start INTEGER NOT NULL CHECK(window_start BETWEEN 0 AND 9007199254740991),
  window_end INTEGER NOT NULL CHECK(window_end BETWEEN 0 AND 9007199254740991),
  trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('vault','health_check','processing','evaluation')),
  job_id TEXT,
  attempt INTEGER,
  request_sequence INTEGER,
  proof_generation TEXT,
  plan_id TEXT,
  payload TEXT,
  availability TEXT NOT NULL CHECK(availability IN ('available','unavailable')),
  CHECK((availability='available' AND payload IS NOT NULL AND json_valid(payload) AND length(payload)<=65536)
    OR (availability='unavailable' AND payload IS NULL)),
  CHECK((trigger_kind='vault' AND job_id IS NULL AND attempt IS NULL AND request_sequence IS NULL AND proof_generation IS NULL AND plan_id IS NULL)
    OR (trigger_kind IN ('health_check','processing','evaluation') AND job_id IS NOT NULL AND length(job_id)>0
      AND attempt IS NOT NULL AND attempt BETWEEN 1 AND 9007199254740991)),
  CHECK(trigger_kind!='processing' OR (request_sequence IS NOT NULL AND request_sequence BETWEEN 1 AND 9007199254740991
    AND proof_generation IS NOT NULL AND length(proof_generation)>0)),
  CHECK((trigger_kind='evaluation' AND plan_id IS NOT NULL) OR (trigger_kind!='evaluation' AND plan_id IS NULL))
);
--> statement-breakpoint
CREATE INDEX quality_trend_actor_sequence ON quality_trend_snapshots(actor,sequence);
--> statement-breakpoint
CREATE UNIQUE INDEX quality_trend_snapshots_id_unique ON quality_trend_snapshots(id);
--> statement-breakpoint
CREATE UNIQUE INDEX quality_trend_snapshots_sample_key_unique ON quality_trend_snapshots(sample_key);
--> statement-breakpoint
CREATE TABLE quality_trend_roots (
  snapshot_id TEXT NOT NULL REFERENCES quality_trend_snapshots(id),
  root_type TEXT NOT NULL CHECK(root_type IN ('note','source')),
  root_id TEXT NOT NULL CHECK(length(root_id) BETWEEN 1 AND 200),
  PRIMARY KEY(snapshot_id,root_type,root_id)
);
--> statement-breakpoint
CREATE INDEX quality_trend_root ON quality_trend_roots(root_type,root_id,snapshot_id);
--> statement-breakpoint
CREATE TRIGGER quality_trend_numeric_insert BEFORE INSERT ON quality_trend_snapshots
WHEN NEW.availability='available'
BEGIN
  SELECT CASE WHEN json_type(NEW.payload)!='array' OR json_array_length(NEW.payload) NOT BETWEEN 1 AND 128
    OR EXISTS(SELECT 1 FROM json_each(NEW.payload) GROUP BY json_extract(value,'$.metric'),json_extract(value,'$.dimension'),json_extract(value,'$.unit') HAVING count(*)>1)
    OR EXISTS(SELECT 1 FROM json_each(NEW.payload) e WHERE
      json_type(e.value)!='object' OR (SELECT count(*) FROM json_each(e.value))!=10
      OR (SELECT count(DISTINCT key) FROM json_each(e.value))!=10
      OR EXISTS(SELECT 1 FROM json_each(e.value) p WHERE p.key NOT IN
        ('metric','value','state','unit','denominator','sampleCount','reasonCode','definitionHash','configurationHash','dimension'))
      OR json_type(e.value,'$.metric')!='text'
      OR json_extract(e.value,'$.metric') NOT IN ('coverage_original','coverage_parsed','coverage_chunk','coverage_lexical_index','coverage_vector_index',
        'processing_failures','task_failure','task_duration_ms','sqlite_main_bytes','sqlite_wal_bytes','usage_estimated_usd','actual_billed_usd',
        'evaluation_official','evaluation_diagnostic')
      OR json_type(e.value,'$.state')!='text' OR json_extract(e.value,'$.state') NOT IN ('known','estimated','unknown')
      OR json_type(e.value,'$.unit')!='text' OR json_extract(e.value,'$.unit') NOT IN ('bytes','ms','USD','ratio','unit','page','row','slide','cell','char','character','token','score')
      OR json_type(e.value,'$.sampleCount')!='integer' OR json_extract(e.value,'$.sampleCount') NOT BETWEEN 0 AND 9007199254740991
      OR (json_type(e.value,'$.denominator')!='null' AND
        (json_type(e.value,'$.denominator') NOT IN ('integer','real') OR json_extract(e.value,'$.denominator') NOT BETWEEN 0 AND 9007199254740991))
      OR (json_extract(e.value,'$.state')='unknown' AND json_type(e.value,'$.value')!='null')
      OR (json_extract(e.value,'$.state')!='unknown' AND
        (json_type(e.value,'$.value') NOT IN ('integer','real') OR json_extract(e.value,'$.value') NOT BETWEEN -9007199254740991 AND 9007199254740991))
      OR (json_extract(e.value,'$.value')<0 AND json_extract(e.value,'$.metric') NOT IN ('evaluation_official','evaluation_diagnostic'))
      OR (json_extract(e.value,'$.state')='estimated' AND json_extract(e.value,'$.metric')!='usage_estimated_usd')
      OR (json_extract(e.value,'$.state')='unknown' AND (json_type(e.value,'$.reasonCode')!='text' OR json_extract(e.value,'$.reasonCode') NOT IN
        ('NOT_COLLECTED','OBSERVATION_UNAVAILABLE','DENOMINATOR_UNKNOWN','ZERO_DENOMINATOR','DURATION_NOT_MEASURED','CLOCK_REVERSED',
         'COST_UNKNOWN','NOT_BILLING','INCOMPLETE_METRIC','AUTHORITY_UNAVAILABLE')))
      OR (json_extract(e.value,'$.state')!='unknown' AND json_type(e.value,'$.reasonCode')!='null')
      OR json_type(e.value,'$.definitionHash')!='text' OR length(json_extract(e.value,'$.definitionHash'))!=64 OR json_extract(e.value,'$.definitionHash') GLOB '*[^a-f0-9]*'
      OR json_type(e.value,'$.configurationHash')!='text' OR length(json_extract(e.value,'$.configurationHash'))!=64 OR json_extract(e.value,'$.configurationHash') GLOB '*[^a-f0-9]*'
      OR json_type(e.value,'$.dimension')!='text' OR json_extract(e.value,'$.dimension') NOT IN ('all','parse','ocr','asr','semantic_units','projection','lexical_index','vector_index')
    ) THEN RAISE(ABORT,'QUALITY_TREND_NUMERIC_ONLY') END;
END;
--> statement-breakpoint
CREATE TRIGGER quality_trend_immutable BEFORE UPDATE ON quality_trend_snapshots
WHEN OLD.availability!='available' OR NEW.availability!='unavailable' OR NEW.payload IS NOT NULL
  OR NEW.sequence IS NOT OLD.sequence OR NEW.id IS NOT OLD.id OR NEW.actor IS NOT OLD.actor OR NEW.sample_key IS NOT OLD.sample_key
  OR NEW.captured_at IS NOT OLD.captured_at OR NEW.window_start IS NOT OLD.window_start OR NEW.window_end IS NOT OLD.window_end
  OR NEW.trigger_kind IS NOT OLD.trigger_kind OR NEW.job_id IS NOT OLD.job_id OR NEW.attempt IS NOT OLD.attempt
  OR NEW.request_sequence IS NOT OLD.request_sequence OR NEW.proof_generation IS NOT OLD.proof_generation OR NEW.plan_id IS NOT OLD.plan_id
BEGIN SELECT RAISE(ABORT,'QUALITY_TREND_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER quality_trend_no_delete BEFORE DELETE ON quality_trend_snapshots
BEGIN SELECT RAISE(ABORT,'QUALITY_TREND_TOMBSTONE_REQUIRED'); END;
--> statement-breakpoint
CREATE TRIGGER quality_trend_root_no_update BEFORE UPDATE ON quality_trend_roots
BEGIN SELECT RAISE(ABORT,'QUALITY_TREND_DEPENDENCY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER quality_trend_root_no_delete BEFORE DELETE ON quality_trend_roots
BEGIN SELECT RAISE(ABORT,'QUALITY_TREND_DEPENDENCY_IMMUTABLE'); END;
