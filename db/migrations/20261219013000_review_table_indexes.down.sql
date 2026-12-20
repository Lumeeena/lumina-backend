-- Rollback for migration 20261219013000: restore prior indexes on
-- contract_storage_history, failed_ledgers, path_payment_hops, and soroban_ttl.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_contract_storage_history_time_range
    ON contract_storage_history (contract_id, network, last_modified_ledger DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_failed_ledgers_sequence
    ON failed_ledgers (sequence, network);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_path_hops_asset
    ON path_payment_hops (asset, network);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_soroban_ttl_contract
    ON soroban_ttl (contract_id, network);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_soroban_ttl_expiry
    ON soroban_ttl (live_until_ledger, network);

DROP INDEX CONCURRENTLY IF EXISTS idx_failed_ledgers_network_sequence;

DROP INDEX CONCURRENTLY IF EXISTS idx_soroban_ttl_network_expiry;

DELETE FROM schema_migrations WHERE version = '20261219013000_review_table_indexes';
