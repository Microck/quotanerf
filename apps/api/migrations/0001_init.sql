-- QuotaNerf D1 / SQLite canonical schema
-- Privacy guarantee: never stores raw GitHub IDs, emails, prompts, file paths, or client IPs.

CREATE TABLE IF NOT EXISTS contributors (
  contributor_hash TEXT PRIMARY KEY,
  account_age_days INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS contributor_tokens (
  token_hash TEXT PRIMARY KEY,
  contributor_hash TEXT NOT NULL REFERENCES contributors(contributor_hash) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_contributor_tokens_contributor
  ON contributor_tokens (contributor_hash);

CREATE TABLE IF NOT EXISTS raw_bursts (
  id TEXT PRIMARY KEY,
  contributor_hash TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  is_canary INTEGER NOT NULL DEFAULT 0,
  canary_nonce TEXT,
  status TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  provider TEXT NOT NULL,
  plan_tier TEXT NOT NULL,
  model TEXT NOT NULL,
  reasoning_effort TEXT NOT NULL,
  cli_version TEXT NOT NULL,
  window_type TEXT NOT NULL,
  window_resets_at_bucket TEXT NOT NULL,
  bucket_utc TEXT NOT NULL,
  start_ts TEXT NOT NULL,
  end_ts TEXT NOT NULL,
  delta_pct REAL NOT NULL,
  delta_input_tokens INTEGER NOT NULL,
  delta_cached_tokens INTEGER NOT NULL,
  delta_cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  delta_output_tokens INTEGER NOT NULL,
  delta_reasoning_tokens INTEGER NOT NULL,
  turns INTEGER NOT NULL,
  received_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_raw_bursts_slice
  ON raw_bursts (provider, plan_tier, window_type, bucket_utc);

CREATE INDEX IF NOT EXISTS idx_raw_bursts_sybil
  ON raw_bursts (contributor_hash, provider, plan_tier, window_type, bucket_utc, status);

CREATE INDEX IF NOT EXISTS idx_raw_bursts_overlap
  ON raw_bursts (contributor_hash, provider, window_type, end_ts);

-- Atomic Sybil cap: at most 1 accepted community vote per contributor per (provider, plan_tier, window_type, hour).
CREATE UNIQUE INDEX IF NOT EXISTS idx_raw_bursts_hourly_vote
  ON raw_bursts (contributor_hash, provider, plan_tier, window_type, bucket_utc)
  WHERE status = 'accepted' AND is_canary = 0;

-- Atomic Canary replay protection: each signed nonce can be ingested at most once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_raw_bursts_canary_nonce
  ON raw_bursts (canary_nonce)
  WHERE canary_nonce IS NOT NULL;

CREATE TABLE IF NOT EXISTS hourly_aggregates (
  provider TEXT NOT NULL,
  plan_tier TEXT NOT NULL,
  window_type TEXT NOT NULL,
  bucket_utc TEXT NOT NULL,
  canary_usd REAL,
  canary_runs INTEGER NOT NULL DEFAULT 0,
  community_q20_usd REAL,
  community_q25_usd REAL,
  community_q30_usd REAL,
  community_q50_usd REAL,
  ci95_low_usd REAL,
  ci95_high_usd REAL,
  iqr_p25_usd REAL,
  iqr_p75_usd REAL,
  unique_contributors INTEGER NOT NULL DEFAULT 0,
  burst_count INTEGER NOT NULL DEFAULT 0,
  median_output_per_turn REAL,
  median_reasoning_per_turn REAL,
  beta_q25_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, plan_tier, window_type, bucket_utc)
);

CREATE TABLE IF NOT EXISTS nerf_alerts (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  plan_tier TEXT NOT NULL,
  window_type TEXT NOT NULL,
  severity TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  baseline_7d_usd REAL NOT NULL,
  current_6h_usd REAL NOT NULL,
  change_pct REAL NOT NULL,
  canary_baseline_usd REAL,
  canary_current_usd REAL,
  canary_change_pct REAL,
  shifted_contributors INTEGER NOT NULL,
  total_contributors INTEGER NOT NULL,
  matched_delta_pct REAL,
  summary TEXT NOT NULL,
  webhook_dispatched_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_nerf_alerts_detected
  ON nerf_alerts (detected_at DESC);

CREATE TABLE IF NOT EXISTS daily_snapshots (
  date_utc TEXT PRIMARY KEY,
  json_key TEXT NOT NULL,
  csv_key TEXT NOT NULL,
  burst_count INTEGER NOT NULL,
  canary_count INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
