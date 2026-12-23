-- Rollback for migration 20270101000000_asset_contract_id (#591).
-- Data loss: dropping contract_id discards every derived SAC contract address.
-- Re-running the forward migration will re-derive them all from the remaining
-- asset_code, asset_issuer, and network columns.

\echo 'Rolling back migration 20270101000000_asset_contract_id...'

DROP INDEX IF EXISTS idx_assets_contract_id;

ALTER TABLE assets DROP COLUMN IF EXISTS contract_id;

DELETE FROM schema_migrations WHERE version = '20270101000000_asset_contract_id';

\echo 'Rollback of migration 20270101000000_asset_contract_id complete.'
