-- #592: expose an asset's Stellar Asset Contract id in GraphQL.
-- Nullable: native XLM has no SAC mapping and existing rows backfill lazily.
ALTER TABLE assets ADD COLUMN IF NOT EXISTS contract_id TEXT;
