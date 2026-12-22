-- Rollback for migration 20261222120000_token_transfers (#589).
-- Data loss: dropping token_transfers discards every indexed SEP-41 movement.

\echo 'Rolling back migration 20261222120000_token_transfers...'

DROP TABLE IF EXISTS token_transfers;

DELETE FROM schema_migrations WHERE version = '20261222120000_token_transfers';

\echo 'Rollback of migration 20261222120000_token_transfers complete.'
