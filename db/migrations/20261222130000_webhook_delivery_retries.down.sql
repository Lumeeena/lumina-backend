-- Down migration 20261222130000: Remove persisted webhook retry schedule (#572).

DROP INDEX IF EXISTS idx_webhook_deliveries_due;

UPDATE webhook_deliveries SET status = 'failed' WHERE status = 'pending';

ALTER TABLE webhook_deliveries
  DROP CONSTRAINT IF EXISTS webhook_deliveries_status_check;

ALTER TABLE webhook_deliveries
  ADD CONSTRAINT webhook_deliveries_status_check
  CHECK (status IN ('delivered', 'failed', 'dead_lettered'));

ALTER TABLE webhook_deliveries
  DROP COLUMN IF EXISTS next_attempt_at;

DELETE FROM schema_migrations
WHERE version = '20261222130000_webhook_delivery_retries';
