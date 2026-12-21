-- Tagged inputs have a different lifetime from installation-local streams.
-- Keep the strictly decoded reports here only, including bins-only uploads.
CREATE TABLE account_inputs (
  revision INTEGER PRIMARY KEY AUTOINCREMENT,
  account_tag TEXT NOT NULL,
  provider TEXT NOT NULL,
  contributor_hash TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  first_ts TEXT NOT NULL,
  weekly_reset TEXT,
  receipt TEXT NOT NULL UNIQUE,
  report TEXT NOT NULL
);
CREATE INDEX account_stream ON account_inputs(account_tag, provider, revision);
CREATE INDEX account_reporter ON account_inputs(contributor_hash, received_at);

-- Remember retired tags briefly so late 5h-only or bins-only uploads cannot
-- resurrect a retired stream and emit duplicate bursts. Purged with raw telemetry.
CREATE TABLE retired_account_tags (
  account_tag TEXT PRIMARY KEY,
  retired_at TEXT NOT NULL
);
CREATE INDEX retired_account_tags_at ON retired_account_tags(retired_at);

CREATE VIEW account_sources AS
  SELECT account_tag, provider, contributor_hash, received_at, start_ts AS first_ts,
    CASE WHEN window_type = '7d' THEN window_resets_at_bucket END AS weekly_reset
    FROM raw_bursts
    WHERE is_canary = 0 AND status != 'monotonicity_rejected' AND (schema_version = 1 OR account_tag IS NULL)
  UNION ALL SELECT account_tag, provider, contributor_hash, received_at, first_ts, weekly_reset FROM account_inputs
  UNION ALL SELECT NULL, provider, contributor_hash, received_at, ts, NULL FROM quota_readings
  UNION ALL SELECT NULL, provider, contributor_hash, received_at, minute_utc, NULL FROM token_bins;

-- A single statement publishes a complete replay. A slower concurrent replay
-- cannot overwrite a newer input or resurrect a retired stream.
CREATE TABLE account_replays (
  account_tag TEXT, provider TEXT, revision INTEGER, legacy_count INTEGER, rows_json TEXT, changed_ids TEXT
);
CREATE TRIGGER publish_account AFTER INSERT ON account_replays BEGIN
  -- Each changed hour feeds at most 24 hours of pooled estimates.
  DELETE FROM hourly_aggregates WHERE provider = NEW.provider AND EXISTS (
    SELECT 1 FROM raw_bursts b WHERE b.id IN (SELECT value FROM json_each(NEW.changed_ids))
      AND b.plan_tier = hourly_aggregates.plan_tier AND b.window_type = hourly_aggregates.window_type
      AND hourly_aggregates.bucket_utc >= b.bucket_utc
      AND julianday(hourly_aggregates.bucket_utc) <= julianday(b.bucket_utc) + 1
  );
  DELETE FROM raw_bursts WHERE account_tag = NEW.account_tag AND provider = NEW.provider;
  INSERT INTO raw_bursts (
    id, contributor_hash, machine_id, status, schema_version, provider, plan_tier,
    model, reasoning_effort, cli_version, window_type, window_resets_at_bucket,
    bucket_utc, start_ts, end_ts, delta_pct, delta_input_tokens, delta_cached_tokens,
    delta_cache_write_tokens, delta_output_tokens, delta_reasoning_tokens, turns,
    received_at, models_json, account_tag
  ) SELECT
    value->>'id', value->>'contributor_hash', value->>'machine_id',
    CASE WHEN value->>'status' = 'accepted' THEN 'outlier_excluded' ELSE value->>'status' END,
    value->>'schema_version', NEW.provider, value->>'plan_tier', value->>'model',
    value->>'reasoning_effort', value->>'cli_version', value->>'window_type',
    value->>'window_resets_at_bucket', value->>'bucket_utc', value->>'start_ts',
    value->>'end_ts', value->>'delta_pct', value->>'delta_input_tokens',
    value->>'delta_cached_tokens', value->>'delta_cache_write_tokens',
    value->>'delta_output_tokens', value->>'delta_reasoning_tokens', value->>'turns',
    value->>'received_at', value->>'models', NEW.account_tag
    FROM json_each(NEW.rows_json);
  -- The installation's untagged vote or another account may already own the slot.
  UPDATE OR IGNORE raw_bursts SET status = 'accepted'
    WHERE id IN (SELECT value->>'id' FROM json_each(NEW.rows_json) WHERE value->>'status' = 'accepted');
  -- Each changed hour feeds at most 24 hours of pooled estimates.
  DELETE FROM hourly_aggregates WHERE provider = NEW.provider AND EXISTS (
    SELECT 1 FROM raw_bursts b WHERE b.id IN (SELECT value FROM json_each(NEW.changed_ids))
      AND b.plan_tier = hourly_aggregates.plan_tier AND b.window_type = hourly_aggregates.window_type
      AND hourly_aggregates.bucket_utc >= b.bucket_utc
      AND julianday(hourly_aggregates.bucket_utc) <= julianday(b.bucket_utc) + 1
  );
  DELETE FROM account_replays WHERE rowid = NEW.rowid;
END;

-- The owner may only have uploaded an opening reading. Capture its machine
-- before removing inputs, invalidate cached hourly aggregates, and retire the tag atomically.
CREATE TABLE account_retirements (account_tag TEXT, owner TEXT, machine_id TEXT, retired_at TEXT);
CREATE TRIGGER retire_account AFTER INSERT ON account_retirements BEGIN
  DELETE FROM hourly_aggregates WHERE EXISTS (
    SELECT 1 FROM raw_bursts b
    WHERE b.account_tag = NEW.account_tag
      AND b.provider = hourly_aggregates.provider
      AND b.plan_tier = hourly_aggregates.plan_tier
      AND b.window_type = hourly_aggregates.window_type
      AND hourly_aggregates.bucket_utc >= b.bucket_utc
      AND julianday(hourly_aggregates.bucket_utc) <= julianday(b.bucket_utc) + 1
  );
  UPDATE OR IGNORE raw_bursts SET contributor_hash = NEW.owner, machine_id = NEW.machine_id
    WHERE account_tag = NEW.account_tag AND contributor_hash != NEW.owner;
  UPDATE raw_bursts SET contributor_hash = NEW.owner, machine_id = NEW.machine_id,
    status = 'outlier_excluded' WHERE account_tag = NEW.account_tag AND contributor_hash != NEW.owner;
  DELETE FROM account_inputs WHERE account_tag = NEW.account_tag;
  UPDATE raw_bursts SET account_tag = NULL WHERE account_tag = NEW.account_tag;
  INSERT OR REPLACE INTO retired_account_tags (account_tag, retired_at) VALUES (NEW.account_tag, NEW.retired_at);
  DELETE FROM account_retirements WHERE rowid = NEW.rowid;
END;
