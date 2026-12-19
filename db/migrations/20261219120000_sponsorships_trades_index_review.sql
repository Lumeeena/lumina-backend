-- Migration 20261219120000: sponsorships and trades index review (#660, #662)
-- Run with: psql $DATABASE_URL -f db/migrations/20261219120000_sponsorships_trades_index_review.sql
--
-- ## How this was measured
--
-- db/schema.sql on Postgres 16 with 200,000 accounts, 120,000 sponsorships
-- (three sponsors hold 60% of them, 200 hold the next 30%, a long tail the
-- rest) and 1,500,000 trades over 90 days, inserted in ledger order as the
-- indexer writes them (half against XLM, two hot pairs, one account in 5% of
-- trades). Every read query on the two tables was run under
-- EXPLAIN (ANALYZE, BUFFERS) before and after, warm cache. Buffers are 8 kB
-- pages touched.
--
-- ## sponsorships (#660)
--
--   query                                          before            after
--   sponsoredAccounts, whale sponsor, first page   25  by_sponsored    19  network_sponsor
--   sponsoredAccounts, small sponsor               3   sponsor         3   network_sponsor
--   sponsoredAccounts page, whale, after cursor    2,265 by_sponsored  110 network_sponsor
--   indexer revoke (DELETE by entry)               5   by_sponsored    3   pkey
--   indexer upsert (ON CONFLICT)                   pkey              pkey
--
--   (new) network, sponsor, sponsored_id   Serves both sponsoredAccounts
--                                          queries index-only; sponsored_id is
--                                          the join key, so a sponsor's rows
--                                          come out in a.address order.
--   idx_sponsorships_sponsor               Replaced by the index above.
--   idx_sponsorships_by_sponsored          Only used as the join's inner side
--                                          because nothing better existed; no
--                                          query looks a sponsorship up by
--                                          sponsored_id alone.
--   idx_sponsorships_type                  0 scans; the primary key
--                                          (sponsored_type, sponsored_id,
--                                          network) covers the same prefix.
--
-- ## trades (#662)
--
--   query                                          before            after
--   latest paging_token (indexer, every poll)      71,503 seq scan   4   network_paging_token
--   trades, unfiltered first page                  11  close_time      5   network_close_time
--   trades, cursor page                            5   close_time      5   network_close_time
--   trades by pair codes                           9   pair            9   pair
--   trades by full pair (type, code, issuer)       5,180 base_asset    5,183 base_asset
--   trades by account (hot / cold)                 24 / 68           24 / 68
--   trades by ledger (subscription replay)         10  close_time      10  network_close_time
--   order book                                     6   counter_asset   6   counter_asset
--   price history, one day                         878 close_time      897 network_close_time
--   top accounts trade legs, 24h                   1,756 close_time    1,796 network_close_time
--
--   (new) network, paging_token            getLatestTradePagingToken was the
--                                          one sequential scan: 1.5 M rows
--                                          sorted on every trades poll.
--   (new) network, ledger_close_time DESC, Every time-ordered query filters on
--         id DESC                          network first and pages by
--                                          (ledger_close_time, id); the plan
--                                          no longer needs an incremental sort.
--   idx_trades_ledger_close_time           Replaced by the index above.
--
--   Kept: idx_trades_pair, _base_asset, _counter_asset, _base_account and
--   _counter_account each serve a query above.
--
-- ## Not index-backed by design
--
--   trades by full pair with issuer: index-backed (base_asset) but reads every
--   row of the pair and sorts, 9 ms for 5,000 rows. An index on all six asset
--   columns plus time would be another ~120 MB on this table for one filter
--   combination; revisit if a pair grows past ~100k trades.
--   order book and price history compare COALESCE(code, '') and
--   COALESCE(issuer, ''), which no plain column index can match; they use the
--   asset-type prefix or the time range instead. Rewriting those predicates is
--   a query change, not an index change.
--
-- ## Note on migration time
--
-- `CONCURRENTLY` so neither the builds nor the drops block the indexer's
-- writes; it cannot run inside a transaction block, which is why this file has
-- no BEGIN/COMMIT. The new indexes are built before anything is dropped, so no
-- query is left without an index, and the history insert is last.

\echo 'Running migration 20261219120000: sponsorships and trades index review...'

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sponsorships_network_sponsor
    ON sponsorships (network, sponsor, sponsored_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trades_network_paging_token
    ON trades (network, paging_token);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trades_network_close_time
    ON trades (network, ledger_close_time DESC, id DESC);

DROP INDEX CONCURRENTLY IF EXISTS idx_sponsorships_sponsor;

DROP INDEX CONCURRENTLY IF EXISTS idx_sponsorships_type;

DROP INDEX CONCURRENTLY IF EXISTS idx_sponsorships_by_sponsored;

DROP INDEX CONCURRENTLY IF EXISTS idx_trades_ledger_close_time;

INSERT INTO schema_migrations (version, applied_at)
VALUES ('20261219120000_sponsorships_trades_index_review', NOW())
ON CONFLICT (version) DO NOTHING;

\echo 'Migration 20261219120000 complete.'
