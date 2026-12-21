-- Short-lived account tag (README "Privacy"). The hourly job clears it once the
-- account's weekly window has reset plus 48 hours; it is never exported.
ALTER TABLE raw_bursts ADD COLUMN account_tag TEXT;
CREATE INDEX idx_raw_bursts_account_tag
  ON raw_bursts (account_tag, provider, start_ts)
  WHERE account_tag IS NOT NULL;
-- One account counts once: at most 1 accepted vote per account per (provider, plan_tier, window_type, hour).
CREATE UNIQUE INDEX idx_raw_bursts_account_vote
  ON raw_bursts (account_tag, provider, plan_tier, window_type, bucket_utc)
  WHERE status = 'accepted' AND is_canary = 0 AND account_tag IS NOT NULL;
-- The oldest installation of an account is the one the server saw first.
CREATE INDEX idx_raw_bursts_first_seen ON raw_bursts (contributor_hash, received_at);
