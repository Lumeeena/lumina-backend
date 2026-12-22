-- Migration: indexed SEP-41 token movements (#589)
--
-- Token transfers, mints, burns and clawbacks share a standard Soroban event
-- shape. This table stores the decoded movements so balances and holders can
-- be queried without re-decoding opaque contract_events rows.
--
-- Rows are keyed by the source contract event and network, and writes use
-- ON CONFLICT DO NOTHING, so re-indexing a ledger range leaves identical rows.

\echo 'Running migration 20261222120000_token_transfers...'

CREATE TABLE IF NOT EXISTS token_transfers (
    event_id          TEXT NOT NULL,
    contract_id       TEXT NOT NULL,
    ledger            BIGINT NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL,
    paging_token      TEXT NOT NULL,
    transaction_hash  TEXT,
    event_type        TEXT NOT NULL,
    from_address      TEXT,
    to_address        TEXT,
    amount            NUMERIC NOT NULL,
    network           TEXT NOT NULL DEFAULT 'mainnet',
    indexed_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (event_id, network),
    CONSTRAINT token_transfers_event_id_check      CHECK (event_id <> ''),
    CONSTRAINT token_transfers_contract_id_check   CHECK (contract_id <> ''),
    CONSTRAINT token_transfers_ledger_check        CHECK (ledger > 0),
    CONSTRAINT token_transfers_paging_token_check  CHECK (paging_token <> ''),
    CONSTRAINT token_transfers_event_type_check    CHECK (event_type IN ('transfer', 'mint', 'burn', 'clawback')),
    CONSTRAINT token_transfers_amount_check        CHECK (amount >= 0)
);

CREATE INDEX IF NOT EXISTS idx_token_transfers_contract_ledger
    ON token_transfers (contract_id, network, ledger DESC);
CREATE INDEX IF NOT EXISTS idx_token_transfers_from
    ON token_transfers (from_address, network, ledger DESC);
CREATE INDEX IF NOT EXISTS idx_token_transfers_to
    ON token_transfers (to_address, network, ledger DESC);
CREATE INDEX IF NOT EXISTS idx_token_transfers_ledger
    ON token_transfers (network, ledger DESC);

INSERT INTO schema_migrations (version, applied_at)
VALUES ('20261222120000_token_transfers', NOW())
ON CONFLICT (version) DO NOTHING;

\echo 'Migration 20261222120000_token_transfers complete.'
