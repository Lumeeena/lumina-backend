-- Migration 20261219013000: index review for contract_storage_history, failed_ledgers,
-- path_payment_hops, and soroban_ttl (#652, #655, #659, #661)
-- Run with: psql $DATABASE_URL -f db/migrations/20261219013000_review_table_indexes.sql
--
-- ## Access-path audit & findings
--
-- 1. contract_storage_history (#652)
--    - Primary key: (contract_id, key, last_modified_ledger, network)
--    - Read query: graphql-server/src/db.ts `getContractStorageKeyHistory`
--        SELECT value, last_modified_ledger, indexed_at
--        FROM contract_storage_history
--        WHERE contract_id = $1 AND key = $2 AND network = $3
--          [AND last_modified_ledger < $4::bigint]
--        ORDER BY last_modified_ledger DESC LIMIT $N
--      Plan: Index Scan on `idx_contract_storage_history_key_lookup
--      (contract_id, key, network, last_modified_ledger DESC)` — already covered.
--    - Unused index dropped: `idx_contract_storage_history_time_range
--      (contract_id, network, last_modified_ledger DESC)` has 0 readers in the
--      codebase and adds write overhead to an append-only history table.
--
-- 2. failed_ledgers (#655)
--    - Primary key: (sequence, network)
--    - Read queries: indexer/src/db.ts
--      a) `getFailedLedgers`:
--           SELECT sequence, error, attempt_count, failed_at
--           FROM failed_ledgers WHERE network = $1 ORDER BY sequence ASC LIMIT $2
--      b) `findLedgerGaps` / `countLedgerGaps`:
--           SELECT sequence FROM failed_ledgers WHERE network = $1
--    - Redundant index dropped: `idx_failed_ledgers_sequence (sequence, network)`
--      is an exact duplicate of `PRIMARY KEY (sequence, network)`.
--    - Added: `idx_failed_ledgers_network_sequence (network, sequence ASC)` so
--      both `network`-scoped reads avoid scanning across networks and
--      `findLedgerGaps`/`countLedgerGaps` can use an Index Only Scan.
--
-- 3. path_payment_hops (#659)
--    - Primary key: (operation_id, hop_index, network)
--    - Read queries: 0 read queries exist in `graphql-server/` or `indexer/`
--      today (write-only via `indexer/src/db.ts`). Lookups by payment
--      (`WHERE operation_id = $1 [AND network = $2] ORDER BY hop_index ASC`)
--      are already index-backed by the primary key's leading `(operation_id,
--      hop_index)` columns.
--    - Unused index dropped: `idx_path_hops_asset (asset, network)` has 0
--      readers and slows down per-hop inserts.
--
-- 4. soroban_ttl (#661)
--    - Primary key: (key, network)
--    - Read queries: 0 read queries exist in `graphql-server/` or `indexer/`
--      today (write-only via `indexer/src/db.ts` ON CONFLICT (key, network)).
--      Migration 025 made both `contract_id` and `live_until_ledger` nullable.
--    - Replaced `idx_soroban_ttl_expiry (live_until_ledger, network)` with
--      partial network-leading `idx_soroban_ttl_network_expiry
--      (network, live_until_ledger ASC) WHERE live_until_ledger IS NOT NULL`
--      so expiry range scans (`WHERE network = $1 AND live_until_ledger <= $2`)
--      use a tight index without indexing NULL unknown-expiry rows.
--    - Unused index dropped: `idx_soroban_ttl_contract (contract_id, network)`
--      has 0 readers.
--
-- ## Note on CONCURRENTLY
--
-- Indexes are created and dropped CONCURRENTLY so indexer writes are never
-- blocked; this file intentionally omits BEGIN/COMMIT. New indexes are built
-- before old ones are dropped.

\echo 'Running migration 20261219013000: table index reviews (#652, #655, #659, #661)...'

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_failed_ledgers_network_sequence
    ON failed_ledgers (network, sequence ASC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_soroban_ttl_network_expiry
    ON soroban_ttl (network, live_until_ledger ASC)
    WHERE live_until_ledger IS NOT NULL;

DROP INDEX CONCURRENTLY IF EXISTS idx_contract_storage_history_time_range;

DROP INDEX CONCURRENTLY IF EXISTS idx_failed_ledgers_sequence;

DROP INDEX CONCURRENTLY IF EXISTS idx_path_hops_asset;

DROP INDEX CONCURRENTLY IF EXISTS idx_soroban_ttl_expiry;

DROP INDEX CONCURRENTLY IF EXISTS idx_soroban_ttl_contract;

INSERT INTO schema_migrations (version, applied_at)
VALUES ('20261219013000_review_table_indexes', NOW())
ON CONFLICT (version) DO NOTHING;

\echo 'Migration 20261219013000 complete.'
