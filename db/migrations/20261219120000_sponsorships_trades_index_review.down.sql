-- Restores the four indexes migration 20261219120000 dropped (from
-- 013_trades, 015_operation_decoding and 017) and removes the three it added.
-- A plain CREATE INDEX blocks writes to the table while it builds; on a large
-- trades table run these by hand with CONCURRENTLY first, and this file then
-- only records the rollback.

CREATE INDEX IF NOT EXISTS idx_sponsorships_sponsor ON sponsorships (sponsor, network);

CREATE INDEX IF NOT EXISTS idx_sponsorships_type ON sponsorships (sponsored_type, network);

CREATE INDEX IF NOT EXISTS idx_sponsorships_by_sponsored ON sponsorships (network, sponsored_id);

CREATE INDEX IF NOT EXISTS idx_trades_ledger_close_time ON trades (ledger_close_time DESC);

DROP INDEX IF EXISTS idx_sponsorships_network_sponsor;
DROP INDEX IF EXISTS idx_trades_network_paging_token;
DROP INDEX IF EXISTS idx_trades_network_close_time;

DELETE FROM schema_migrations WHERE version = '20261219120000_sponsorships_trades_index_review';
