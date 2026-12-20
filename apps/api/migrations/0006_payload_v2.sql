-- Schema v2: collectors send absolute quota readings and per-minute token bins.
-- The server builds bursts from them. Bursts stay the only public granularity.

-- Per-model and per-effort token breakdown of bursts built from v2 data (JSON array).
ALTER TABLE raw_bursts ADD COLUMN models_json TEXT;

-- plan_tier '' means the collector could not resolve a plan for that reading.
CREATE TABLE quota_readings (
  contributor_hash TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  window_type TEXT NOT NULL,
  ts TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  used_pct REAL NOT NULL,
  resets_at TEXT NOT NULL,
  plan_tier TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (contributor_hash, machine_id, provider, window_type, ts_ms, used_pct, resets_at, plan_tier)
);

CREATE TABLE token_bins (
  contributor_hash TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  minute_ms INTEGER NOT NULL,
  minute_utc TEXT NOT NULL,
  model TEXT NOT NULL,
  reasoning_effort TEXT NOT NULL,
  cli_version TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER NOT NULL,
  turns INTEGER NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (contributor_hash, machine_id, provider, minute_ms, model, reasoning_effort, cli_version)
);

-- Where each stream's burst chain stands, so each upload continues it.
CREATE TABLE burst_chains (
  contributor_hash TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  window_type TEXT NOT NULL,
  last_ts_ms INTEGER NOT NULL,
  anchor_ts TEXT NOT NULL,
  anchor_used_pct REAL NOT NULL,
  anchor_resets_at TEXT NOT NULL,
  anchor_plan_tier TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (contributor_hash, machine_id, provider, window_type)
);

-- Retrying the first upload must never rewind a stream that has since advanced.
CREATE TABLE stream_restarts (
  receipt TEXT PRIMARY KEY,
  received_at TEXT NOT NULL
);

CREATE INDEX idx_quota_readings_received ON quota_readings (received_at);
CREATE INDEX idx_token_bins_received ON token_bins (received_at);
CREATE INDEX idx_stream_restarts_received ON stream_restarts (received_at);

-- Serialize updates for one installation stream. A crashed worker cannot hold it forever.
CREATE TABLE stream_writers (
  contributor_hash TEXT NOT NULL, machine_id TEXT NOT NULL, provider TEXT NOT NULL,
  owner TEXT NOT NULL, expires_ms INTEGER NOT NULL,
  PRIMARY KEY (contributor_hash, machine_id, provider)
);
