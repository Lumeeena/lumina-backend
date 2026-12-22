-- Registry metadata and immutable activity feed (#568, #569).
CREATE TABLE IF NOT EXISTS registry_registrations (
  network text NOT NULL,
  contract_id text NOT NULL,
  name text NOT NULL,
  categories text[] NOT NULL DEFAULT '{}',
  stake numeric NOT NULL DEFAULT 0,
  verification text,
  active boolean NOT NULL DEFAULT true,
  updated_ledger bigint NOT NULL,
  PRIMARY KEY (network, contract_id)
);

CREATE TABLE IF NOT EXISTS registry_activity (
  id bigserial PRIMARY KEY,
  network text NOT NULL,
  contract_id text NOT NULL,
  type text NOT NULL CHECK (type IN ('registered', 'deactivated', 'deregistered', 'slashed', 'verified')),
  ledger bigint NOT NULL,
  transaction_hash text,
  details jsonb NOT NULL DEFAULT '{}',
  UNIQUE (network, contract_id, type, ledger, transaction_hash)
);

CREATE INDEX IF NOT EXISTS idx_registry_activity_feed
  ON registry_activity (network, ledger DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_registry_activity_type
  ON registry_activity (network, type, ledger DESC, id DESC);
