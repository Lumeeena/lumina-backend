-- Migration 20261222130000: Persist webhook retry schedule across restarts (#572).
--
-- A pending delivery row records when its next attempt is due. Workers claim
-- due rows with FOR UPDATE SKIP LOCKED, so several replicas can poll without
-- delivering the same attempt twice.

\echo 'Running migration 20261222130000_webhook_delivery_retries...'

ALTER TABLE webhook_deliveries
  DROP CONSTRAINT IF EXISTS webhook_deliveries_status_check;

ALTER TABLE webhook_deliveries
  ADD CONSTRAINT webhook_deliveries_status_check
  CHECK (status IN ('pending', 'delivered', 'failed', 'dead_lettered'));

ALTER TABLE webhook_deliveries
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
  ON webhook_deliveries (next_attempt_at, id)
  WHERE status = 'pending';

INSERT INTO schema_migrations (version, applied_at)
VALUES ('20261222130000_webhook_delivery_retries', NOW())
ON CONFLICT (version) DO NOTHING;

\echo 'Migration 20261222130000_webhook_delivery_retries complete.'
