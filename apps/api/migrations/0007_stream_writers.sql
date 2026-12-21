CREATE INDEX idx_quota_readings_received ON quota_readings (received_at);
CREATE INDEX idx_token_bins_received ON token_bins (received_at);
CREATE INDEX idx_stream_restarts_received ON stream_restarts (received_at);

-- Serialize updates for one installation stream. A crashed worker cannot hold it forever.
CREATE TABLE stream_writers (
  contributor_hash TEXT NOT NULL, machine_id TEXT NOT NULL, provider TEXT NOT NULL,
  owner TEXT NOT NULL, expires_ms INTEGER NOT NULL,
  PRIMARY KEY (contributor_hash, machine_id, provider)
);
