# Lumina Backend

> Stellar event indexer + Apollo GraphQL API + PostgreSQL schema for Lumina, an open-source event indexer and GraphQL data layer for the Stellar network.

Part of the Lumina project, split across three repos:

- [lumina-frontend](https://github.com/Lumeeena/lumina-frontend) — Next.js explorer UI
- [lumina-backend](https://github.com/Lumeeena/lumina-backend) — this repo
- [lumina-contracts](https://github.com/Lumeeena/lumina-contracts) — Soroban Registry contract

API consumers: start with [docs/API_GUIDE.md](docs/API_GUIDE.md), and see
[docs/AUTHENTICATION.md](docs/AUTHENTICATION.md) for API keys and rate limits.
TypeScript consumers can use the generated, typed client `@lumina/client`
instead of hand-writing queries and types; see [docs/CLIENT_SDK.md](docs/CLIENT_SDK.md).
Every error carries a stable `extensions.code`; the taxonomy is in
[docs/ERROR_CODES.md](docs/ERROR_CODES.md).
Bulk-export consumers: [docs/EXPORT_FORMATS.md](docs/EXPORT_FORMATS.md)
documents every exported column and its unit, with a worked example.
Each release carries its GraphQL schema (`schema.graphql`, plus an
introspection JSON) as release assets, for generating a client pinned to a
version; see [API Versioning](docs/API_GUIDE.md#api-versioning).

Every document in `docs/` is listed, grouped for operators, API consumers and
contributors, in the [documentation index](docs/README.md).

Contributors: the reasoning behind the design — why subscriptions run over
Postgres `LISTEN`/`NOTIFY` rather than a broker, why decoded contract events
live in one shared JSONB table rather than a table per contract, why memo search
is trigram rather than `tsvector` — is in [docs/adr/](docs/adr/). Each record
states the context, the options that were rejected and why, and the costs that
were accepted.

## Structure

```
indexer/         Polls Stellar Horizon, writes ledgers/transactions/operations/accounts
                  to Postgres, and (opt-in) indexes Soroban contract events via RPC
graphql-server/   Apollo GraphQL API — reads from Postgres, falls back to Horizon
                  only for accounts that haven't been indexed yet
shared/           The Horizon client and the request throttle both services use, one copy
db/               PostgreSQL schema, migrations, and role grants
docker/           Dockerfiles + docker-compose.yml for postgres + indexer + graphql
```

## How It Works

One indexer process polls every declared network and one GraphQL server serves
them all, separated by a `network` column rather than by running the stack once
per chain:

```
              ┌── Horizon (mainnet) ──┐
              │                       │
   indexer/ ──┼──▶ PostgreSQL ────────┼──▶ graphql-server/ ──▶ lumina-frontend
              │      every row has    │       one resolver set,
              │      a `network`      │       `network` in the schema
              │       column          │              ▲
              └── Soroban RPC ────────┴──────────────┘
                     (contract events, opt-in)
                        ▲            ▲
        Lumina Registry ┘            └─ one registry per network
           (discovery, opt-in)             (opt-in discovery)
```

- Every table's primary key is composite over `network`. Mainnet ledger 42 and
  testnet ledger 42 are different rows, and the same `G…` account exists on both,
  so a single-column key would have one network's rows silently overwrite the
  other's.
- The indexer runs one independent loop per network, each with its own resume
  cursor, contract-event cursor, account cache and discovered contract ids. One
  network's Horizon being slow or unreachable does not stop the others.
- Each network polls its own Registry deployment if configured, and its reads are
  signed against that network's passphrase.
- A single-network deployment sets none of this: unset `NETWORKS` and the flat
  `HORIZON_URL` / `SOROBAN_RPC_URL` / `NETWORK_PASSPHRASE` describe exactly one
  network, which is what this project did until multi-network support landed.

See [`docs/MULTI_NETWORK.md`](docs/MULTI_NETWORK.md) for the whole scheme, and
its migration section for adding a second network to a running deployment.

### Real-time path

Queries read from Postgres. Subscriptions add a push path alongside it, over
Postgres `LISTEN`/`NOTIFY` — the indexer and the GraphQL server are separate
processes, so an in-memory `PubSub` cannot join them, and both already hold a
connection to the same database.

```
indexer/                          graphql-server/                   client
   │                                    │                              │
   │ BEGIN                              │ LISTEN lumina_indexed        │
   │  INSERT ledger/txs/ops             │ (one supervised connection)  │
   │  pg_notify('lumina_indexed', …)    │                              │
   │ COMMIT ─────────────────────▶ notification ──▶ read that ledger   │
   │                                    │           from Postgres      │
   │                                    │              └──▶ push ─────▶│  ws://…/graphql
```

Two things are deliberate here:

- **The notification is queued inside the writing transaction.** Postgres
  delivers notifications at commit, so a rolled-back ledger announces nothing
  and no subscriber is ever told about rows that did not land.
- **The payload carries counts, not content.** Postgres caps a NOTIFY payload
  at 8000 bytes and a busy ledger's transaction hashes alone exceed that, so the
  notification names the ledger and the server reads the rows back out of the
  database. One extra query per ledger (~5s apart) buys a payload that cannot
  overflow or silently truncate.

Subscriptions are served over `graphql-ws` at `ws://localhost:4000/graphql` —
the same path and port as queries:

```graphql
subscription {
  newTransaction {
    hash
    ledger
    sourceAccount
    successful
  }
}
subscription {
  accountActivity(address: "G…") {
    id
    type
    amount
    asset
  }
}
```

`accountActivity` matches operations that _touch_ the address — `source_account`
plus the counterparty fields in `details` — not merely those it submitted, so
being paid counts.

A [Lumina Registry](https://github.com/Lumeeena/lumina-contracts) is deployed
on testnet at `CAYUDQPV3RKPM3EXDFGI3457FV677JLUCJ4OLKWGCUBPRIHYKXK3WFAZ` with
one demo entry (itself), used to verify the discovery wiring below end-to-end
against a live contract.

### Custom event schemas

A project can register a schema describing how its contract's events decode into
named, typed fields — "subgraph-style" indexing on top of the generic
`contract_events` table — and query them through `customEvents` with typed
filters:

```graphql
customEvents(
  contractId: "C…"
  event: "transfer"
  where: [{ field: "amount", op: GT, value: "1000" }]
) { items { fields { name type value } } }
```

Registration is a CLI operation against the database, so a schema can be
iterated on without a transaction, and the Registry keeps deciding _which_
contracts are indexed rather than _how_ they decode:

```bash
npm run register-schema -w @lumina/indexer -- apply transfer-schema.json
```

See [docs/CUSTOM_SCHEMAS.md](docs/CUSTOM_SCHEMAS.md) for the format, a worked
example, and what happens when a schema stops matching its contract.

Existing liquidity-pool reserve rows can be repaired from Horizon's current
pool state:

```bash
DATABASE_URL="$DATABASE_URL" npm run repair:liquidity-pools -w @lumina/indexer -- \
  --network mainnet --horizon-url https://horizon.stellar.org
```

Run once for each configured network after upgrading. The indexer also refreshes
known pools periodically and after pool deposit or withdrawal operations.

### Search and asset filtering

Memo search, ranked by relevance:

```graphql
search(query: "ORDER-4471", limit: 20) {
  items { hash memo ledger }
  pageInfo { hasNextPage cursor }
}
```

Ranking is **trigram similarity, not full-text search**. `to_tsvector` is built
for prose — it stems words and discards short tokens — and Stellar memos are
mostly not prose: order references, exchange deposit tags, invoice numbers.
Stemming `ORDER-4471` is not merely unhelpful, it is wrong. Trigram treats the
memo as a string, so substrings, typos and case differences all behave the same
way, and one GIN index serves both ranking and `ILIKE`. An exact
case-insensitive match is pinned above every fuzzy one, because pasting a full
memo means looking for that transaction rather than things resembling it.

Search cursors encode the ranking tuple rather than a row id, so a page
boundary holds as new ledgers land. An `OFFSET` would shift every later page by
one whenever a newly indexed transaction sorted earlier, duplicating a row
across the seam.

Filtering operations by asset:

```graphql
operations(asset: "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN", limit: 20) {
  items { id type amount asset }
}
```

Use `XLM` (or `native`) for the native asset, which carries no code or issuer on
an operation — without handling that explicitly the most common asset on the
network would be unfindable. A filter matches the asset in all three roles it
can appear in: the payment asset, and either side of an offer. Code and issuer
are always matched together, which is the whole reason issuers exist.

### Index migration time

`db/migrations/004_search_indexes.sql` adds one GIN trigram index and three
expression indexes. On a populated deployment the GIN build is the slow part, so
the migration uses `CREATE INDEX CONCURRENTLY` — it takes longer but does not
hold a write lock, so the indexer keeps running through it. That is also why the
file has no `BEGIN`/`COMMIT`: `CONCURRENTLY` cannot run inside a transaction
block.

Expression indexes rather than generated columns for the asset fields: same
effect for these queries, without rewriting every row in `operations`.

```bash
psql $DATABASE_URL -f db/migrations/004_search_indexes.sql
```

### Query plans

An index existing is not the same as the planner using it. `db/explain/` builds
a production-shaped scratch database, runs every main query through
`EXPLAIN ANALYZE`, and records the *shape* of each plan — nodes, indexes used,
sequential scans, rows — as `db/explain/baseline.json`, so a query that quietly
stops using its index shows up as a diff instead of as a latency graph months
later.

```bash
npm run explain:seed     # build the scratch database (slow, once)
npm run explain          # capture plans and report
npm run explain:check    # compare against the baseline; non-zero on a regression
npm run explain:update   # re-record the baseline
```

Point it at a scratch database with `EXPLAIN_DATABASE_URL`; it truncates every
table. It does not run in CI — on a small dataset the sequential scan is the
correct plan, so a CI-sized database would report exactly the queries this is
meant to catch as healthy. The recorded findings, and the indexes that would fix
them, are in [docs/QUERY_PLANS.md](docs/QUERY_PLANS.md).

### Index audits

Plan baselines show whether a query uses its index. They can't show whether an
index is paid for and never read. Indexes cost something on every write, and
the indexer's write path is the bottleneck. So a table's indexes are reviewed
against measured usage, and every index must name the query that reads it.

`db/audit/` measures this for `trustlines`. It replays real mainnet operations
through the indexer's own write path and reports index scans, HOT updates, WAL
and growth:

```bash
npm run audit:trustlines -- fetch 400   # cache mainnet operations from Horizon (once)
npm run audit:trustlines -- replay      # apply them to an empty scratch database
npm run audit:trustlines -- report      # read-only stats; safe on a deployment
psql $DATABASE_URL -f db/audit/trustlines.sql   # the same report, without Node
```

Point `replay` at a scratch database with `AUDIT_DATABASE_URL`. It refuses a
non-empty `trustlines` table. The first review dropped all four secondary
indexes on `trustlines`: HOT updates went from 0% to 97% and WAL fell by half.
The measurements, and how the table grows, are in
[docs/TRUSTLINES_INDEX_REVIEW.md](docs/TRUSTLINES_INDEX_REVIEW.md).

`assets` has API reads as well as indexer writes, so its audit also seeds real
mainnet and testnet asset populations and runs the API's own `getAssets` and
`getAssetByKey` against them:

```bash
npm run audit:assets -- fetch 400       # the same operation cache as audit:trustlines
npm run audit:assets -- fetch-assets 4  # cache asset populations from Horizon (once)
npm run audit:assets -- run <label>     # seed, replay, read and EXPLAIN on a scratch database
npm run audit:assets -- report          # read-only stats; safe on a deployment
psql $DATABASE_URL -f db/audit/assets.sql       # the same report, without Node
```

That review dropped four unused indexes and moved `network` to the front of the
listing index. Replay WAL fell by 17%, and a testnet listing page went from
1,819 buffers to 65. The measurements and the table's growth are in
[docs/ASSETS_INDEX_REVIEW.md](docs/ASSETS_INDEX_REVIEW.md).

`ledgers` is append-only: one row per closed ledger, written once per five
seconds and read through the primary key. Its audit is SQL-only because the
question is which index the existing queries choose, not a write replay:

```bash
psql "$DATABASE_URL" -f db/audit/ledgers.sql
```

The review found the primary key serving every API read and
`idx_ledgers_closed_at` serving only the retention prune. It also found
`indexerStatus` scanning the whole table to compute `MAX(indexed_at)`; that
query now reads the tip row directly (734 ms → 0.1 ms at 2.5M rows). The
measurements, the multi-network index that was measured and rejected, and the
growth/retention numbers are in
[docs/LEDGERS_INDEX_REVIEW.md](docs/LEDGERS_INDEX_REVIEW.md).

`operations` is the table the indexer writes most and the API reads most. Its
audit replays real mainnet ledgers through `indexLedger`, runs every API query
over the table, and measures a retention round:

```bash
npm run audit:operations -- fetch 1000     # cache mainnet ledgers from Horizon (once)
npm run audit:operations -- run <label>    # replay, read, prune and EXPLAIN on a scratch database
npm run audit:operations -- report         # read-only stats; safe on a deployment
psql $DATABASE_URL -f db/audit/operations.sql   # the same report, without Node
```

That review replaced nine secondary indexes with seven (migration 019): the
indexer's WAL fell 54% and the table's indexes 65%, and the operations listing
went from a sequential scan to 134 buffers. It also found that at its defaults
the retention prune removes fewer operations an hour than mainnet adds. The
measurements and the growth numbers are in
[docs/OPERATIONS_INDEX_REVIEW.md](docs/OPERATIONS_INDEX_REVIEW.md).

## Run with Docker

```bash
docker compose -f docker/docker-compose.yml up
```

- GraphQL: http://localhost:4000/graphql
- PostgreSQL: localhost:5432

## Run locally

```bash
# once
psql $DATABASE_URL -f db/schema.sql

# once — the least-privilege roles the services connect as (see
# docs/DATABASE_ROLES.md). Needs a superuser connection the first time: it
# creates roles and moves object ownership.
psql "$ADMIN_DATABASE_URL" \
  -v graphql_password="$LUMINA_GRAPHQL_PASSWORD" \
  -v indexer_password="$LUMINA_INDEXER_PASSWORD" \
  -f db/roles.sql
psql "$ADMIN_DATABASE_URL" -f db/verify_roles.sql   # asserts the grants

# indexer
cd indexer && npm install && npm run dev

# graphql server
cd graphql-server && npm install && npm run dev
```

Each service then runs against its own role rather than the owning one:
`DATABASE_URL=postgresql://lumina_indexer:…` for the indexer and
`postgresql://lumina_graphql:…` for the GraphQL server. The server is
read-only, so it cannot write even if a resolver is compromised; the indexer
can write its seven indexed tables and nothing else. Operator commands that do
write — `db/migrations/*.sql`, `npm run manage-keys` — use an `lumina_owner`
connection instead.

### Indexer environment variables

Configuration is shared with the GraphQL server and described in full in
[`docs/MULTI_NETWORK.md`](docs/MULTI_NETWORK.md). Set `NETWORKS` to index more
than one chain; leave it unset and the flat variables below describe a single
network, exactly as before.

| Variable                          | Default                              | Notes                                                                                                                                                                                                                                               |
| --------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NETWORKS`                        | unset                                | Comma-separated networks to index, in declaration order (`mainnet`, `testnet`, `futurenet`). One polling loop runs per network                                                                                                                      |
| `PRIMARY_NETWORK`                 | first of `NETWORKS`                  | The network named by the flat variables when `NETWORKS` is unset, and the default for the `network` GraphQL argument. Registry discovery does **not** use it — that is per network                                                     |
| `<NAME>_HORIZON_URL`              | —                                    | Required for every name in `NETWORKS`, e.g. `MAINNET_HORIZON_URL`                                                                                                                                                                                   |
| `<NAME>_HISTORY_ARCHIVE_URL`       | unset                                | Optional archive root for that network's historical backfill; checkpoints are read directly and do not use Horizon                                                                                                                                 |
| `<NAME>_SOROBAN_RPC_URL`          | unset                                | Per-network Soroban RPC; unset disables contract events for that network                                                                                                                                                                            |
| `<NAME>_NETWORK_PASSPHRASE`       | per network name                     | Passphrase the network's transactions are signed against                                                                                                                                                                                            |
| `<NAME>_INDEXED_CONTRACT_IDS`     | `INDEXED_CONTRACT_IDS`               | Per-network override of the shared contract list                                                                                                                                                                                                    |
| `HORIZON_URL`                     | `https://horizon.stellar.org`        | Single-network deployments: one or more comma-separated Horizon base URLs in failover order (ignored when `NETWORKS` is set)                                                                                                                        |
| `HISTORY_ARCHIVE_URL`              | unset                                | Optional Stellar history archive root for single-network historical backfill; see [`docs/HISTORY_ARCHIVE_BACKFILL.md`](docs/HISTORY_ARCHIVE_BACKFILL.md)                                                                                           |
| `DATABASE_URL`                    | `postgresql://localhost:5432/lumina` |                                                                                                                                                                                                                                                     |
| `DB_WRITE_POOL_MAX`               | `10`                                 | Maximum connections in the write pool (ledger writes, events, trades, retries, retention). Falls back to `DB_POOL_MAX`, then to pg's default. Written work keeps its own connections, so a long-running read cannot starve it.                         |
| `DB_READ_POOL_MAX`                | `10`                                 | Maximum connections in the read pool (gap scans, integrity checks, schema loads, queue reads). Falls back to `DB_POOL_MAX`, then to pg's default; a long-running read can only exhaust this pool.                                                     |
| `DB_POOL_MAX`                     | unset                                | Shared fallback for both indexer pools when the per-pool variable above is unset. Both pools point at `DATABASE_URL` (no separate replica is assumed), so one instance's connection budget is write + read; the combined pool size of all indexer and graphql-server replicas plus other clients must stay under Postgres `max_connections` (default 100). |
| `DB_POOL_IDLE_TIMEOUT`            | `10000`                              | Milliseconds before an idle connection is closed                                                                                                                                                                                                    |
| `DB_POOL_CONNECTION_TIMEOUT`      | `0`                                  | Milliseconds to wait for a connection before failing (0 = wait forever)                                                                                                                                                                             |
| `START_LEDGER`                    | latest                               | Only used when the DB is empty                                                                                                                                                                                                                      |
| `BACKFILL_START_LEDGER`           | unset                                | Optional start ledger for walking backwards through history independently of forward indexing; uses the configured archive when present, otherwise Horizon                                                                                                                                                       |
| `BACKFILL_END_LEDGER`             | unset                                | Optional end ledger for backfill (defaults to earliest indexed ledger minus 1)                                                                                                                                                                       |
| `POLL_INTERVAL_MS`                | `5000`                               |                                                                                                                                                                                                                                                     |
| `LEDGER_RETRY_ATTEMPTS`           | `3`                                  | How many times a ledger whose fetch/index fails is retried before the cursor stops at it. More attempts ride out a longer Horizon outage but hold the cursor back while retrying; fewer move the cursor on sooner, at the cost of more history gaps |
| `LEDGER_RETRY_BASE_MS`            | `500`                                | Delay before the first retry in milliseconds; doubles each attempt, so this also sets the maximum wait between attempts                                                                                                                             |
| `HORIZON_MIN_REQUEST_INTERVAL_MS` | `100`                                | Minimum spacing between outbound Horizon requests; adapts automatically on 429 responses (see adaptive rate limiting below)                                                                                                                         |
| `HORIZON_MAX_REQUEST_INTERVAL_MS` | `10000`                              | Maximum spacing between Horizon requests when backing off from rate limits                                                                                                                                                                          |
| `HORIZON_AUTH_TOKEN`              | unset                                | Optional Bearer token for authenticated Horizon endpoints; allows higher rate limits with paid or self-hosted providers. Never logged                                                                                                               |
| `HORIZON_TIP_WEIGHT_FACTOR`       | `2`                                  | Relative priority factor for tip vs backfill requests; tip requests get weighted higher to prevent backfill from delaying real-time indexing                                                                                                        |
| `SOROBAN_RPC_URL`                 | unset                                | Single-network deployments: enables Soroban contract event indexing                                                                                                                                                                                 |
| `LEDGER_SOURCE`                   | `horizon`                            | Where ledgers, transactions and operations are read from: `horizon`, or `rpc` for Soroban RPC `getLedgers` (needs a Soroban RPC URL for every network; no effects are written). See [docs/HORIZON_CONTRACT.md](docs/HORIZON_CONTRACT.md#4-soroban-rpc-ledger-source) |
| `RPC_LEDGER_BATCH_SIZE`           | `10`                                 | Ledgers fetched per `getLedgers` call when `LEDGER_SOURCE=rpc` (1-200)                                                                                                                                                                              |
| `SOROBAN_REQUEST_TIMEOUT_MS`      | `10000`                              | Longest one Soroban RPC call may take. Event polling shares the ledger loop, so without a bound a node that never answers stops ledger indexing too (see [docs/CHAOS_TESTING.md](docs/CHAOS_TESTING.md))                                          |
| `INDEXED_CONTRACT_IDS`            | unset                                | Comma-separated contract IDs to index events for; requires a Soroban RPC URL                                                                                                                                                                        |
| `REGISTRY_CONTRACT_ID`            | unset                                | Lumina Registry contract to poll for additional contract IDs; inherited by every network, requires a Soroban RPC URL + `REGISTRY_READ_ACCOUNT`                                                                                        |
| `REGISTRY_READ_ACCOUNT`           | unset                                | Any funded G... account used to simulate the registry's read calls — no secret key needed, simulation doesn't sign or submit. Inherited by every network                                                                              |
| `<NAME>_REGISTRY_CONTRACT_ID`     | unset                                | Registry contract for one network (e.g. `TESTNET_REGISTRY_CONTRACT_ID`), overriding the flat default. Each network deploys its own registry, and its reads use that network's own passphrase                                     |
| `<NAME>_REGISTRY_READ_ACCOUNT`    | unset                                | Read account for one network's registry, overriding the flat default                                                                                                                                                                                 |
| `<NAME>_REGISTRY_NETWORK_PASSPHRASE` | the network's own passphrase      | Passphrase to simulate one network's registry reads with. Only needed when a network's registry does not live on the network it is registered under                                                                                        |
| `REGISTRY_NETWORK_PASSPHRASE`     | unset                                | Overrides the passphrase used for every registry read. Unset by default, so each network's registry read uses that network's own passphrase                                                                                                          |

#### Adaptive rate limiting

The indexer automatically adapts its Horizon request rate to avoid 429 responses:

- **Backoff on 429**: Doubles the request interval (up to `HORIZON_MAX_REQUEST_INTERVAL_MS`) when rate-limited
- **Retry-After support**: Respects the `Retry-After` header when present
- **Gradual recovery**: After 10 consecutive successful requests, reduces the interval by 10% toward `HORIZON_MIN_REQUEST_INTERVAL_MS`
- **Separate budgets**: Tip and backfill traffic use separate throttles; backfill yields when tip requests are queued, preventing backfill from delaying real-time indexing
- **Authentication**: Set `HORIZON_AUTH_TOKEN` to use authenticated endpoints with higher limits; the token is never logged or exposed via the debug endpoint

These metrics expose the throttle state:

- `lumina_horizon_throttle_interval_ms` — Current request interval by purpose (tip/backfill)
- `lumina_horizon_queued_requests` — Requests waiting in the throttle queue
- `lumina_horizon_wait_time_seconds` — Time spent waiting before making a request

Soroban event indexing and registry discovery are both entirely opt-in at
the code level — the indexer behaves exactly as it did before these
variables were introduced when they're unset. `docker/docker-compose.yml`
sets them by default, though, pointed at the deployed testnet registry, so
`docker compose up` shows real contract events out of the box; unset them
there to disable it. When `REGISTRY_CONTRACT_ID` is set, discovered contract
IDs are merged with `INDEXED_CONTRACT_IDS` (the registry is polled roughly
once a minute, independent of the 5s ledger poll loop).

Every network indexes its own registry, so a multi-network deployment names one
per chain rather than sharing the flat default:

```bash
NETWORKS=mainnet,testnet \
MAINNET_SOROBAN_RPC_URL=https://mainnet.sorobanrpc.example \
MAINNET_REGISTRY_CONTRACT_ID=<registry deployed on mainnet> \
TESTNET_SOROBAN_RPC_URL=https://soroban-testnet.stellar.org \
TESTNET_REGISTRY_CONTRACT_ID=CAYUDQPV3RKPM3EXDFGI3457FV677JLUCJ4OLKWGCUBPRIHYKXK3WFAZ \
TESTNET_REGISTRY_READ_ACCOUNT=<any funded testnet G... address> \
npm run dev
```

Each network's registry read is signed against that network's own passphrase,
taken from its configuration. A network that polls no registry simply doesn't
set the variables; a network that sets only one of the contract id and read
account fails at startup rather than silently discovering nothing.

Example against the deployed testnet registry on a single-network deployment:

```bash
SOROBAN_RPC_URL=https://soroban-testnet.stellar.org \
REGISTRY_CONTRACT_ID=CAYUDQPV3RKPM3EXDFGI3457FV677JLUCJ4OLKWGCUBPRIHYKXK3WFAZ \
REGISTRY_READ_ACCOUNT=<any funded testnet G... address> \
npm run dev
```

### Indexer observability environment variables

| Variable                         | Default                                                       |
| -------------------------------- | ------------------------------------------------------------- |
| `HEALTH_PORT`                    | `9090` — port serving `/health`, `/ready` and `/metrics`      |
| `INDEXER_LEADER_LOCK`            | `true` — single-writer guard; a second indexer on the same database waits as standby. `false` disables it. See `docs/INDEXER_CONTROL_FLOW.md` §5 |
| `INDEXER_LEADER_RETRY_MS`        | `5000` — how often a standby retries the leader lock          |
| `HEALTH_MAX_SECONDS_SINCE_INDEX` | `60` — stall threshold before `/health` reports 503           |
| `HEALTH_MAX_LAG_LEDGERS`         | `20` — lag threshold before `/health` reports 503             |
| `LOG_LEVEL`                      | `info`                                                        |
| `LOG_PRETTY`                     | unset — `true` for human-readable local logs                  |
| `LOG_SAMPLE_RATE`                | `0.01` — fraction of routine success logs emitted (see below) |

Routine success logs — one per indexed ledger, plus one per contract-event and
custom-decode batch — are sampled with `LOG_SAMPLE_RATE`, because at a 5s poll
they are the highest-volume source in the indexer and they are measurement
duplicates of the Prometheus counters in `metrics.ts`. `1` logs every one of
them, `0` logs none.

Warnings and errors are never sampled. The sampled path is a separate method
(`routineLogger(...).success()`), so there is no way to log a failure through a
logger that drops lines; `indexer/src/logger.test.ts` asserts that at rate 0 a
warning and an error are still emitted.

An emitted line carries a `suppressed` field with the number of routine
successes dropped since the previous emitted line, so a sampled stream still
shows how much work happened rather than implying nothing did. An unusable
`LOG_SAMPLE_RATE` falls back to the default and says so, instead of stopping the
indexer from starting.

### GraphQL server environment variables

| Variable                        | Default                                                                                                                                                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                  | `postgresql://localhost:5432/lumina` — primary; used for auth, health, metrics, exports and `LISTEN`                                                                                                                                       |
| `READ_DATABASE_URL`             | unset — optional read-only replica used for GraphQL queries. When unset (or equal to `DATABASE_URL`) every query uses the primary, so no separate connection is opened. See `docs/DATABASE_OPERATIONS.md` for the replication-lag caveats. |
| `DB_POOL_MAX`                   | `10`                                                                                                                                                                                                                                       | Database connection pool size. Must be sized against Postgres `max_connections` and other service instances. |
| `DB_POOL_IDLE_TIMEOUT`          | `10000`                                                                                                                                                                                                                                    | Milliseconds before an idle connection is closed                                                             |
| `DB_POOL_CONNECTION_TIMEOUT`    | `0`                                                                                                                                                                                                                                        | Milliseconds to wait for a connection before failing (0 = wait forever)                                      |
| `PORT`                          | `4000`                                                                                                                                                                                                                                     |
| `LOG_LEVEL`                     | `info` — `debug` for per-ledger detail                                                                                                                                                                                                     |
| `LOG_PRETTY`                    | unset — `true` for human-readable local logs                                                                                                                                                                                               |
| `MAX_SUBSCRIPTIONS`             | `500` — concurrent subscriptions before new ones are refused                                                                                                                                                                               |
| `SUBSCRIPTION_QUEUE_LIMIT`      | `64` — notifications buffered per subscriber before the oldest are dropped                                                                                                                                                                 |
| `ALLOW_ANONYMOUS_ACCESS`        | `true` — set `false` to require an API key on every query                                                                                                                                                                                  |
| `API_KEY_HEADER`                | `x-api-key` — header the key is read from                                                                                                                                                                                                  |
| `NETWORKS`                      | unset — same scheme as the indexer; every query takes an optional `network` argument naming one of them. `NETWORKS` must name the same set of networks the indexer declared                                                                 |
| `PRIMARY_NETWORK`               | first of `NETWORKS` — which network serves a request that does not name one                                                                                                                                                                |
| `<NAME>_HORIZON_URL`            | the flat `HORIZON_URL` — per-network Horizon fallback base URL. Optional, but a network without one cannot fall back to Horizon for unindexed accounts                                                                                  |
| `PERSISTED_QUERIES`             | `true` — automatic persisted queries; set `false` to refuse hash-only requests                                                                                                                                                             |
| `PERSISTED_QUERIES_TTL_SECONDS` | `604800`                                                                                                                                                                                                                                   | How long a registered hash stays cached (in-memory; a restart empties it)                                    |
| `LATEST_LEDGER_CACHE_TTL_MS`    | `4000`                                                                                                                                                                                                                                     | Milliseconds to cache an indexed `latestLedger` result; Horizon fallback results are never cached            |
| `HORIZON_REQUEST_TIMEOUT_MS`    | `2000`                                                                                                                                                                                                                                     | Per-request timeout for GraphQL Horizon fallbacks                                                            |

GraphQL account fallbacks are limited to four concurrent Horizon requests and
negative account results are cached in-process for 30 seconds. The
`lumina_graphql_horizon_account_fallbacks_total` metric reports Horizon hits,
misses, and negative-cache responses.

`MAX_SUBSCRIPTIONS` is a ceiling, not a lifetime budget: closing a subscription
frees its slot. Past it, a new subscription is refused with a clear error rather
than degrading every existing one.

`SUBSCRIPTION_QUEUE_LIMIT` bounds what one stalled client — a paused browser
tab, a wedged socket — can accumulate in the server's heap. Past it the _oldest_
notifications are dropped, because on a live feed a client catching up wants the
head of the stream, not a replay of a backlog it no longer cares about.

`ALLOW_ANONYMOUS_ACCESS` defaults to `true` because that is the state the API is
in today: every existing client is anonymous, and introducing keys must not break
any of them. An unrecognised value resolves to _false_ rather than `true`, so a
typo in a security switch cannot silently leave the API open.

`PERSISTED_QUERIES` decides whether a client may send the SHA-256 of a query
instead of the query itself: the first request carries both, later ones carry
the hash alone. An unrecognised value fails at startup rather than silently
leaving it on, and switching it off makes the server answer
`PERSISTED_QUERY_NOT_SUPPORTED` so clients fall back to full documents. This is
cache, not a safelist — it answers "I have seen this document", never "this
document is allowed".

### Authentication

A request may carry an API key, and the server turns it into a **caller** — an
id, a label, and that key's rate limit — attached to the GraphQL context.
Per-key rate limits, quotas and audit all read that caller rather than the key.

```bash
curl -H "x-api-key: lum_..." http://localhost:4000/graphql \
  -d '{"query":"{ latestLedger { sequence } }"}'
```

Anonymous requests keep working, so nothing changes for a client that sends no
key. Set `ALLOW_ANONYMOUS_ACCESS=false` to require one. Create and revoke keys
with [`manage-keys`](docs/API_KEY_MANAGEMENT.md).

Three properties of this layer are load-bearing:

- **The key is never logged and never echoed.** It is read, hashed, compared and
  dropped. Rejections name the failure, not the value, and an unknown key is
  reported identically to a revoked one — distinguishing them would confirm to
  an attacker that a guessed key really was issued and later cut off. The
  operator still gets the distinction, in the log line and the metric.
- **The digest comparison is constant-time** (`crypto.timingSafeEqual`). The
  digest is not the secret, so this is a second line of defence rather than the
  primary protection — SHA-256 preimage-resistance is what actually protects a
  leaked `api_keys` table. What it buys is that the accept/reject decision does
  not depend on _where_ two values first differ.
- **A request that cannot be attributed never reaches a resolver.** The
  middleware runs ahead of the body parser as well as the GraphQL layer, so an
  unauthenticated caller cannot make the server buffer a payload, and a 401 comes
  back before any query is parsed.

The header name is configurable with `API_KEY_HEADER`; the name is matched
case-insensitively, and a key sent under a different header is treated as no key
at all. `lumina_graphql_auth_total{caller,outcome}` counts requests by presented
credential and outcome (`resolved`, `rejected`, `revoked`) — that is how you tell
a misconfigured client from someone guessing at keys.

**Subscriptions are not authenticated.** A websocket cannot present an HTTP
header, so `ws://…/graphql` connections are always the anonymous caller. That path
needs its own work before `ALLOW_ANONYMOUS_ACCESS=false` is a complete lock-down.

## Observability

Both services expose Prometheus metrics and a real health endpoint. `docker
compose ps` reports accurate health rather than "running", because the checks
measure _progress_ rather than liveness — a polling loop that is up and no
longer writing ledgers is the failure that actually happens, and it is
indistinguishable from a healthy one without this.

| Endpoint                        | Service                                    |
| ------------------------------- | ------------------------------------------ |
| `http://localhost:4000/health`  | GraphQL server — runs a real `SELECT 1`    |
| `http://localhost:4000/metrics` | GraphQL server                             |
| `http://localhost:9090/health`  | Indexer — 503 once indexing stalls         |
| `http://localhost:9090/ready`   | Indexer — 503 until the first ledger lands |
| `http://localhost:9090/metrics` | Indexer                                    |

Run the local stack with Prometheus and a provisioned Grafana dashboard:

```bash
docker compose -f docker/docker-compose.yml --profile observability up
```

Grafana is on http://localhost:3001 (admin/admin), Prometheus on
http://localhost:9091. The dashboard, datasource and alert rules are checked in
under `docker/observability/`.

Logs are structured JSON via `pino`, with values as fields rather than
interpolated into the message, so a ledger number is queryable rather than
greppable. `LOG_LEVEL` sets verbosity and `LOG_PRETTY=true` gives readable
output locally.

### What "unhealthy" means

Thresholds live in one place — `docker/observability/alerts.yml` — and the
services' own health checks mirror them, so a page, a red container and a red
dashboard panel never disagree.

| Condition                          | Threshold           | Severity |
| ---------------------------------- | ------------------- | -------- |
| No ledger indexed                  | > 60s               | critical |
| Behind Horizon                     | > 20 ledgers for 5m | warning  |
| Horizon 429 rate                   | > 0.1/s for 5m      | warning  |
| Indexing errors                    | > 0.05/s for 10m    | warning  |
| Queries waiting on a DB connection | any, for 5m         | warning  |
| LISTEN connection down             | > 5m                | warning  |
| GraphQL error ratio                | > 5% for 10m        | warning  |
| Registry discovery failing         | repeatedly, for 15m | warning  |
| Webhook deliveries dead-lettered   | any, within 15m     | warning  |

Both indexer thresholds are configurable with
`HEALTH_MAX_SECONDS_SINCE_INDEX` and `HEALTH_MAX_LAG_LEDGERS`.

### Runbook: indexing lag is high

1. **Check whether it is Horizon rate limiting.** Look at
   `lumina_horizon_requests_total{status="429"}` — this is the metric the whole
   layer exists for, because a sustained 429 rate silently breaks account
   lookups and used to be visible only in raw logs. If it is non-zero, the
   adaptive rate limiting will automatically back off and recover. You can also
   manually adjust `HORIZON_MIN_REQUEST_INTERVAL_MS` and `HORIZON_MAX_REQUEST_INTERVAL_MS`
   if needed, or use `HORIZON_AUTH_TOKEN` for authenticated access with higher limits.
2. **Check whether the indexer is writing at all.**
   `time() - lumina_last_successful_index_timestamp_seconds` climbing without
   bound means the loop is wedged rather than slow. `curl localhost:9090/health`
   names the failing check.
3. **Check the database.** `/health` reports `database: unreachable` when the
   pool cannot answer `SELECT 1`. On the GraphQL side,
   `lumina_db_pool_waiting > 0` means queries are queuing for a connection — a
   latency cliff with no error to point at.
4. **Check how long writes are taking.**
   `lumina_ledger_index_duration_seconds` p95 rising alongside a healthy
   Horizon points at Postgres, not the network.
5. **Check which loop is failing.** `lumina_indexing_errors_total` is labelled
   by loop (`ledger`, `registry`, `contract-events`, `custom-schema`), so a
   broken custom schema is distinguishable from a Horizon outage.

### Runbook: subscriptions stopped delivering

`lumina_graphql_listener_connected` at 0 means the Postgres `LISTEN` connection
is down and reconnecting; queries are unaffected and this is not fatal to
health. If it stays down, check Postgres connectivity from the GraphQL
container. `lumina_graphql_subscriptions_rejected_total` increasing means
clients are hitting the `MAX_SUBSCRIPTIONS` ceiling.

### Runbook: registry discovery is failing

`RegistryDiscoveryFailing` means polls of the Lumina Registry contract keep
erroring. The indexer carries on with the contracts it already knew about, so
nothing else looks wrong, but contracts registered since the last good poll are
not indexed.

1. **Find the network and the error.** The metric has no network label. Look for
   `registry polling failed` in the indexer logs; the line carries `network` and
   `err`.
2. **If the RPC is unreachable or rate limiting**, check that network's Soroban
   RPC URL. Contract event indexing uses the same endpoint, so
   `lumina_indexing_errors_total{loop="contract-events"}` usually rises too.
3. **If the read account is not found**, `REGISTRY_READ_ACCOUNT` (or
   `<NAME>_REGISTRY_READ_ACCOUNT`) must be a funded account on that network.
   Testnet accounts disappear when testnet is reset.
4. **If the simulation fails**, check that `REGISTRY_CONTRACT_ID` is deployed on
   that network and that any `REGISTRY_NETWORK_PASSPHRASE` override matches it.
5. **Confirm recovery.** The next successful poll logs
   `registry discovery complete` and replaces the stale list. No restart is
   needed unless you changed configuration.

### Runbook: webhook deliveries are dead-lettered

`WebhookDeliveriesDeadLettered` means at least one event was given up on. Dead
letters are not retried, so the customer has missed that event.

1. **Find who is affected and why.**

   ```sql
   SELECT d.webhook_id, d.api_key_id, r.url, r.active, d.attempt, d.http_status, d.error,
          COUNT(*) AS dead_letters, MAX(d.delivered_at) AS latest
   FROM webhook_deliveries d
   JOIN webhook_registrations r ON r.id = d.webhook_id
   WHERE d.status = 'dead_lettered'
     AND d.delivered_at > NOW() - INTERVAL '1 hour'
   GROUP BY 1, 2, 3, 4, 5, 6, 7
   ORDER BY dead_letters DESC;
   ```

2. **If one webhook is affected**, the receiver is the likely cause. An
   `http_status` means it answered with an error; without one, `error` holds the
   connection failure. Contact the owner of that API key.
3. **If many unrelated webhooks fail at once**, suspect our side: check outbound
   network access and DNS from the GraphQL container.
4. **If `attempt` is 0**, the URL failed validation before anything was sent, for
   example because it now resolves to a private address. The webhook is disabled
   straight away. Do not re-enable it until the owner has explained the change.
5. **Restore delivery.** A webhook is also disabled after repeated dead letters
   (`active = false`). Once the receiver is fixed, the owner registers it again.
   Events missed in the meantime are not replayed; their payloads are kept in
   `webhook_deliveries.payload` if the customer needs them.

### Database Backup & Restore Runbook

The indexer records full historical ledger state in PostgreSQL that cannot be reconstructed from chain tip alone. See [docs/DATABASE_RESTORE_RUNBOOK.md](docs/DATABASE_RESTORE_RUNBOOK.md) for the operational runbook covering:

- Backup strategy, snapshot isolation, and recommended cadence
- Step-by-step restoration procedure and expected duration benchmarks
- Indexer startup catch-up behavior against restored databases
- Gap detection queries and remediation procedures

## Testing

```bash
npm test   # runs indexer + graphql-server test suites
```

The subscription integration tests need a real Postgres and are skipped without
one, since they exist to check the things a faked `pg` client cannot: that
Postgres actually delivers a NOTIFY, that a rolled-back one is never delivered,
and that killing the listener's backend surfaces as the events the reconnect
supervisor waits for.

```bash
TEST_DATABASE_URL=postgresql://lumina:lumina@localhost:5432/lumina \
  npm run test:integration -w @lumina/graphql-server
```

CI runs them against its own Postgres service.

### Contract, chaos and soak tests

Three suites test the services together rather than one at a time. All three
need `TEST_DATABASE_URL`, and create and drop databases of their own on it; the
chaos and soak tests also need both services built (`npm run build`), because
they run them.

```bash
npm run test:contract       # indexer ↔ GraphQL server agreement on operations.details
npm run test:chaos          # fail Postgres, Horizon and Soroban RPC; require recovery
npm run test:soak:detector  # the soak test's leak detector, against known series and a leaking process
SOAK_DURATION_MS=3600000 npm run test:soak   # the stack under load for an hour; fails on a resource trend
```

- **Contract** — real mainnet operations, one per shape Horizon returns, written
  through the indexer and read back through every server reader of
  `operations.details`. What the two sides agree on is in
  [docs/OPERATIONS_DETAILS_CONTRACT.md](docs/OPERATIONS_DETAILS_CONTRACT.md).
- **Chaos** — the whole stack running, with each dependency failed in turn and
  then together; the services must recover under their own restart policy and
  nothing else. What each failure does, and how long recovery takes, is in
  [docs/CHAOS_TESTING.md](docs/CHAOS_TESTING.md).
- **Soak** — the stack under sustained load, sampling memory, handles and
  Postgres connections, failing on a sustained upward trend rather than waiting
  for a crash. Runs weekly in CI (`.github/workflows/soak.yml`); see
  [docs/SOAK_TESTING.md](docs/SOAK_TESTING.md).

## License

MIT
