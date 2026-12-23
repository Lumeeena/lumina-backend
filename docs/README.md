# Documentation index

Every document in `docs/`, grouped by who usually needs it. A document can be
useful to more than one group; it is listed where most readers look for it.
The project overview, configuration tables and local commands are in the
[root README](../README.md).

## Operators

Running, deploying, backing up and watching a Lumina deployment.

### Deployment

- [Running Lumina on Kubernetes](KUBERNETES.md): the kustomize base, the overlays, probes and the PodDisruptionBudget
- [Staging deployment](STAGING_DEPLOYMENT.md): running staging, seeding it from production and promoting to production
- [Releasing](RELEASING.md): tagging a release and what the release workflow publishes
- [Base image pins](BASE_IMAGES.md): how container images are pinned by digest and updated
- [Multiple networks](MULTI_NETWORK.md): serving mainnet and testnet from one deployment
- [Secrets and credentials](SECRETS.md): where database credentials and other secrets come from
- [Request hardening](SECURITY_HARDENING.md): error masking and slow-operation logging on the GraphQL server
- [API key management CLI](API_KEY_MANAGEMENT.md): issuing, listing and revoking API keys

### Database

- [Database operations](DATABASE_OPERATIONS.md): read replicas, index usage, bulk export, migrations and migration testing
- [PostgreSQL operations](POSTGRES_OPERATIONS.md): object-storage exports, alert thresholds and insert-heavy table maintenance
- [Database roles](DATABASE_ROLES.md): the least-privilege roles each service connects with
- [Database migration rollback](MIGRATION_ROLLBACK.md): down migrations and which migrations are irreversible
- [Data retention](RETENTION.md): what the indexer keeps, and how to prune it
- [Operations details storage and TOAST tuning](OPERATIONS_DETAILS_STORAGE_TUNING.md): keeping the largest table healthy
- [Query plans](QUERY_PLANS.md): the `EXPLAIN ANALYZE` plan of every main query, checked in CI

### Backups and recovery

- [Database backups](BACKUPS.md): what is backed up, how often, and where
- [Full backup and restore runbook](DATABASE_RESTORE_RUNBOOK.md): step-by-step restore and post-restore checks
- [Disaster recovery runbook](DISASTER_RECOVERY.md): recovering a lost database and filling gaps, with measured timings
- [Stellar history archive backfill](HISTORY_ARCHIVE_BACKFILL.md): rebuilding history from a history archive

### Observability and reliability

- [Observability environment variables](OBSERVABILITY.md): OpenTelemetry tracing and Sentry error reporting
- [Shipping logs to an aggregator](LOG_SHIPPING.md): the structured log format and collectors
- [Service level objectives](SLOS.md): SLOs, error budgets and the metrics behind them
- [Response memory ceiling](RESPONSE_MEMORY.md): what bounds a response's memory and how the ceiling is checked
- [Indexing guarantees and completeness](INDEXING_GUARANTEES.md): what is indexed, how fast, and what can be missed
- [Infrastructure improvements roadmap](INFRASTRUCTURE_IMPROVEMENTS_ROADMAP.md): planned indexer infrastructure work

## API consumers

Building a client against the GraphQL API or reading exports.

- [GraphQL API consumer guide](API_GUIDE.md): worked examples, pagination, errors and API versioning (start here)
- [Authenticating with the Lumina API](AUTHENTICATION.md): API keys and rate limits
- [TypeScript client (`@lumina/client`)](CLIENT_SDK.md): the generated, typed client
- [Error codes](ERROR_CODES.md): every `extensions.code` the API returns
- [Schema field deprecation policy](SCHEMA_DEPRECATION.md): how fields are deprecated and removed
- [Account state at a past ledger](ACCOUNT_STATE_HISTORY.md): `account(address:, asOfLedger:)`
- [Asset issuer metadata and lookalike detection](ASSET_METADATA.md)
- [Asset and trustline analytics](asset-analytics.md)
- [Contract storage indexing](CONTRACT_STORAGE.md): Soroban contract storage entries and their history
- [Custom event schemas](CUSTOM_SCHEMAS.md): decoding Soroban events into typed fields
- [Export formats and schemas](EXPORT_FORMATS.md): every exported column and its unit
- [Bulk data export / ETL pipeline](export-pipeline.md)

## Contributors

How the code works, why it is built this way, and how it is tested.

### Architecture

- [Indexer control flow and architecture](INDEXER_CONTROL_FLOW.md): the ingestion loops, leader lock and retries
- [Horizon dependency and field contract](HORIZON_CONTRACT.md): every Horizon endpoint and field the indexer uses
- [The `operations.details` contract](OPERATIONS_DETAILS_CONTRACT.md): what the indexer writes and the GraphQL server reads
- [Data dictionary](DATA_DICTIONARY.md): every table and column in `db/schema.sql`
- [Constructing SQL](SQL_CONSTRUCTION.md): how queries are built safely
- [TypeScript strict compiler options](TYPESCRIPT_STRICTNESS.md)

### Architecture decision records

- [Architecture decision records](adr/README.md): what an ADR is and how to write one
- [ADR template](adr/0000-template.md)
- [0001. Real-time subscriptions use Postgres LISTEN/NOTIFY, not a broker](adr/0001-realtime-subscriptions-over-listen-notify.md)
- [0002. Decoded custom events live in one shared JSONB table](adr/0002-one-shared-jsonb-table-for-custom-events.md)
- [0003. Memo search is trigram similarity, not `tsvector`](adr/0003-trigram-search-instead-of-tsvector.md)
- [0004. Every indexed row is scoped to a network, in the key](adr/0004-network-in-every-key.md)
- [0005. `operations` is partitioned by ledger range](adr/0005-partition-operations-by-ledger-range.md)
- [0006. One process, N independent polling loops, one database](adr/0006-one-process-n-polling-loops.md)
- [0007. Drop the unused Redis cache module and dependency](adr/0007-drop-unused-redis-cache.md)

### Design reviews

- [Account balance history decision](BALANCE_HISTORY_DECISION.md)
- [Operations indexing strategies: JSONB vs columns](asset_fields_indexing_review.md)
- [Assets index review](ASSETS_INDEX_REVIEW.md)
- [Ledgers index review](LEDGERS_INDEX_REVIEW.md)
- [Operations index review](OPERATIONS_INDEX_REVIEW.md)
- [Trustlines index review](TRUSTLINES_INDEX_REVIEW.md)
- [`ledger_retry_queue` review](LEDGER_RETRY_QUEUE_REVIEW.md)

### Development and testing

- [Local development setup](LOCAL_DEVELOPMENT_SETUP.md): from clone to running services
- [Testing the Horizon client with recorded responses](HORIZON_FIXTURES.md)
- [SQL snapshot testing](SQL_SNAPSHOT_TESTING.md)
- [Chaos testing](CHAOS_TESTING.md): dependency failures, each tested in isolation
- [Soak testing](SOAK_TESTING.md): long runs that catch leaks
