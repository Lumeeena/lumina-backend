/**
 * PostgreSQL-backed query layer for the GraphQL resolvers. All functions
 * take a `Pool` (or anything with a compatible `.query()`) so tests can
 * inject a fake client the same way indexer/src/db.test.ts does.
 *
 * Two functions here build their WHERE clause at runtime from optional
 * filters. They follow the rule in docs/SQL_CONSTRUCTION.md — values are
 * bound, identifiers come from fixed tables — and the tests beside them assert
 * the exact statement that results, so a value that started being interpolated
 * would fail a test rather than pass review.
 */
import { Pool } from 'pg';
import {
  cursorCondition,
  KEYSETS,
  CountPrecision,
  InvalidCursorError,
  type PaginationDirection,
  type TotalCount,
} from './pagination';

/**
 * Keeps a dropped Postgres connection from taking the server down.
 *
 * pg-pool emits `error` on the pool when an idle client's connection dies — a
 * Postgres restart, a failover, `pg_terminate_backend` — and with no listener
 * that is an unhandled `'error'` event: the process exits, and every open
 * subscription goes with it. A client checked out of the pool is worse off:
 * pg-pool removes its own listener for the duration, so a connection dying in
 * the middle of a request raises the same unhandled event on the client.
 *
 * Both are handled here. The pool replaces an idle client itself, so that case
 * only needs reporting. For a checked-out client the request in flight already
 * rejects with the same error and is answered as a failed request, and
 * `release()` discards a client that is no longer queryable, so the client
 * listener only has to exist.
 */
export function handlePoolErrors(pool: Pool, onIdleClientError: (err: Error) => void): Pool {
  pool.on('error', onIdleClientError);
  pool.on('connect', client => {
    client.on('error', () => undefined);
  });
  return pool;
}

// ─── Row shapes (snake_case, matching db/schema.sql) ──────────────────────────

interface LedgerRow {
  sequence: string;
  network: string;
  closed_at: Date;
  transaction_count: number;
  operation_count: number;
  base_fee: string;
  base_reserve: string;
}

/** Row shape from the transactions table (snake_case to match db schema). */
export interface TransactionRow {
  hash: string;
  network: string;
  ledger: string;
  created_at: Date;
  source_account: string;
  fee_charged: string;
  operation_count: number;
  successful: boolean;
  memo_type: string | null;
  memo: string | null;
}

/** Row shape from the operations table (snake_case to match db schema). */
export interface OperationRow {
  id: string;
  network: string;
  type: string;
  transaction_hash: string;
  ledger: string;
  created_at: Date;
  source_account: string;
  details: Record<string, unknown>;
}

interface AccountRow {
  address: string;
  network: string;
  sequence: string;
  subentry_count: number;
  last_modified_ledger: string;
  num_sponsored: number;
  num_sponsoring: number;
  balances: HorizonBalance[];
  flags: Record<string, boolean>;
  thresholds: Record<string, number>;
}

interface HorizonBalance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
  limit?: string;
  buying_liabilities?: string;
  selling_liabilities?: string;
}

interface EventRow {
  id: string;
  network: string;
  type: string;
  contract_id: string;
  ledger: string;
  created_at: Date;
  paging_token: string;
  topics: string[];
  value: unknown;
  transaction_hash: string | null;
}

interface ContractStorageEntryRow {
  contract_id: string;
  network: string;
  key: string;
  durability: string;
  state: string;
  value: unknown;
  value_xdr: string | null;
  live_until_ledger: string | null;
  last_modified_ledger: string;
}

interface ContractStorageKeyHistoryRow {
  value: unknown;
  last_modified_ledger: string;
  indexed_at: Date;
}

const TRANSACTION_COLUMNS =
  'hash, network, ledger, created_at, source_account, fee_charged, operation_count, successful, memo_type, memo';
const OPERATION_COLUMNS = `id, network, type, transaction_hash, ledger, created_at, source_account,
  jsonb_build_object(
    'from', details->'from',
    'to', details->'to',
    'amount', details->'amount',
    'asset_type', details->'asset_type',
    'asset_code', details->'asset_code',
    'asset_issuer', details->'asset_issuer',
    'starting_balance', details->'starting_balance',
    'funder', details->'funder',
    'account', details->'account',
    'into', details->'into',
    'offer_id', details->'offer_id',
    'price', details->'price',
    'selling_asset_type', details->'selling_asset_type',
    'selling_asset_code', details->'selling_asset_code',
    'selling_asset_issuer', details->'selling_asset_issuer',
    'buying_asset_type', details->'buying_asset_type',
    'buying_asset_code', details->'buying_asset_code',
    'buying_asset_issuer', details->'buying_asset_issuer',
    'bump_to', details->'bump_to',
    'name', details->'name',
    'value', details->'value'
  ) AS details`;
const LEDGER_COLUMNS =
  'sequence, network, closed_at, transaction_count, operation_count, base_fee, base_reserve';
const ACCOUNT_COLUMNS =
  'address, network, sequence, subentry_count, last_modified_ledger, num_sponsored, num_sponsoring, balances, flags, thresholds';
const EVENT_COLUMNS = 'id, network, type, contract_id, ledger, created_at, paging_token, topics, value, transaction_hash';
const CONTRACT_STORAGE_ENTRY_COLUMNS =
  'contract_id, network, key, durability, state, value, value_xdr, live_until_ledger, last_modified_ledger';
const TRADE_COLUMNS = `id, paging_token, ledger_close_time, trade_type, base_account, base_amount,
  base_asset_type, base_asset_code, base_asset_issuer, base_offer_id, counter_account, counter_amount,
  counter_asset_type, counter_asset_code, counter_asset_issuer, counter_offer_id, base_is_seller,
  price_n, price_d, price, network`;

// ─── GraphQL-shaped mappers (camelCase, matching schema.graphql) ──────────────

/** Convert LedgerRow (database snake_case) to GraphQL camelCase Ledger shape. */
export function mapLedger(row: LedgerRow) {
  return {
    network: row.network,
    sequence: Number(row.sequence),
    closedAt: row.closed_at.toISOString(),
    transactionCount: row.transaction_count,
    operationCount: row.operation_count,
    baseFee: Number(row.base_fee),
    baseReserve: Number(row.base_reserve),
  };
}

/** Convert TransactionRow (database snake_case) to GraphQL camelCase Transaction shape. */
export function mapTransaction(row: TransactionRow) {
  return {
    network: row.network,
    hash: row.hash,
    ledger: Number(row.ledger),
    createdAt: row.created_at.toISOString(),
    sourceAccount: row.source_account,
    feeCharged: row.fee_charged,
    operationCount: row.operation_count,
    successful: row.successful,
    memoType: row.memo_type,
    memo: row.memo,
  };
}

/** Horizon's asset_type/asset_code/asset_issuer triplet, collapsed to the single string GraphQL exposes. */
function formatAsset(type?: string, code?: string, issuer?: string): string | null {
  if (!type) return null;
  if (type === 'native') return 'XLM';
  // A liquidity pool share (`liquidity_pool_shares`) has a type and neither a
  // code nor an issuer, so there is no CODE:ISSUER to give; it used to come
  // out as "null:null". See docs/OPERATIONS_DETAILS_CONTRACT.md.
  if (!code || !issuer) return null;
  return `${code}:${issuer}`;
}

/** Convert OperationRow (database snake_case) to GraphQL camelCase Operation shape. */
export function mapOperation(row: OperationRow) {
  const d = row.details;
  return {
    network: row.network,
    id: row.id,
    // Not in the schema: the list ordering is (ledger, id), so the cursor for the
    // next page needs the ledger the id was drawn from.
    ledger: Number(row.ledger),
    type: row.type.toUpperCase(),
    createdAt: row.created_at.toISOString(),
    transactionHash: row.transaction_hash,
    sourceAccount: row.source_account,
    from: (d['from'] as string) ?? null,
    to: (d['to'] as string) ?? null,
    amount: (d['amount'] as string) ?? null,
    asset: formatAsset(d['asset_type'] as string, d['asset_code'] as string, d['asset_issuer'] as string),
    startingBalance: (d['starting_balance'] as string) ?? null,
    funder: (d['funder'] as string) ?? null,
    createdAccount: row.type === 'create_account' ? (d['account'] as string) ?? null : null,
    mergeDestination: row.type === 'account_merge' ? (d['into'] as string) ?? null : null,
    offerId: (d['offer_id'] as string) ?? null,
    price: (d['price'] as string) ?? null,
    selling: formatAsset(d['selling_asset_type'] as string, d['selling_asset_code'] as string, d['selling_asset_issuer'] as string),
    buying: formatAsset(d['buying_asset_type'] as string, d['buying_asset_code'] as string, d['buying_asset_issuer'] as string),
    bumpSequence: row.type === 'bump_sequence' ? (d['bump_to'] as string) ?? null : null,
    dataName: row.type === 'manage_data' ? (d['name'] as string) ?? null : null,
    dataValue: row.type === 'manage_data' ? (d['value'] as string) ?? null : null,
  };
}

export interface NormalizedAccount {
  network: string;
  address: string;
  sequence: string;
  subentry_count: number;
  last_modified_ledger: number;
  num_sponsored: number;
  num_sponsoring: number;
  balances: HorizonBalance[];
  flags: Record<string, boolean>;
  thresholds: Record<string, number>;
}

/** Convert NormalizedAccount (database snake_case) to GraphQL camelCase Account shape. */
export function mapAccount(a: NormalizedAccount) {
  return {
    network: a.network,
    address: a.address,
    sequence: a.sequence,
    subentryCount: a.subentry_count,
    lastModifiedLedger: a.last_modified_ledger,
    numSponsored: a.num_sponsored,
    numSponsoring: a.num_sponsoring,
    balances: a.balances.map(b => ({
      assetType: b.asset_type,
      assetCode: b.asset_code ?? null,
      assetIssuer: b.asset_issuer ?? null,
      balance: b.balance,
      limit: b.limit ?? null,
      buyingLiabilities: b.buying_liabilities ?? null,
      sellingLiabilities: b.selling_liabilities ?? null,
    })),
    flags: {
      authRequired: a.flags['auth_required'] ?? false,
      authRevocable: a.flags['auth_revocable'] ?? false,
      authImmutable: a.flags['auth_immutable'] ?? false,
      authClawbackEnabled: a.flags['auth_clawback_enabled'] ?? false,
    },
    thresholds: {
      lowThreshold: a.thresholds['low_threshold'] ?? 0,
      medThreshold: a.thresholds['med_threshold'] ?? 0,
      highThreshold: a.thresholds['high_threshold'] ?? 0,
    },
  };
}

/** Convert EventRow (database snake_case) to GraphQL camelCase ContractEvent shape. */
export function mapEvent(row: EventRow) {
  return {
    network: row.network,
    id: row.id,
    type: row.type,
    contractId: row.contract_id,
    ledger: Number(row.ledger),
    createdAt: row.created_at.toISOString(),
    pagingToken: row.paging_token,
    topics: row.topics,
    value: row.value === null ? null : JSON.stringify(row.value),
    transactionHash: row.transaction_hash,
  };
}

/**
 * Durability and state are stored lowercase; the schema enums are uppercase.
 *
 * A row the indexer wrote is always one of the two, but the mapping is
 * deliberate about an unknown value rather than passing it through: a typo in a
 * future indexer would otherwise surface as an unresolvable GraphQL enum error
 * on read, and failing here names the bad row instead.
 */
function durabilityEnum(durability: string): 'PERSISTENT' | 'TEMPORARY' {
  if (durability === 'persistent') return 'PERSISTENT';
  if (durability === 'temporary') return 'TEMPORARY';
  throw new Error(`unknown contract storage durability in database: ${durability}`);
}

function storageStateEnum(state: string): 'ACTIVE' | 'ARCHIVED' {
  if (state === 'active') return 'ACTIVE';
  if (state === 'archived') return 'ARCHIVED';
  throw new Error(`unknown contract storage state in database: ${state}`);
}

export function mapContractStorageEntry(row: ContractStorageEntryRow) {
  return {
    network: row.network,
    contractId: row.contract_id,
    key: row.key,
    durability: durabilityEnum(row.durability),
    state: storageStateEnum(row.state),
    // An archived entry has no readable value, so this is null rather than the
    // last value the indexer happened to see — a stale value presented as
    // current is exactly the confusion the archived state exists to prevent.
    value: row.state === 'archived' ? null : row.value === null ? null : JSON.stringify(row.value),
    valueXdr: row.state === 'archived' ? null : row.value_xdr,
    lastModifiedLedger: Number(row.last_modified_ledger),
    liveUntilLedger: row.live_until_ledger === null ? null : Number(row.live_until_ledger),
  };
}

export function mapContractStorageKeyHistoryEntry(row: ContractStorageKeyHistoryRow) {
  return {
    value: row.value === null ? null : JSON.stringify(row.value),
    ledger: Number(row.last_modified_ledger),
    createdAt: row.indexed_at.toISOString(),
  };
}

// ─── Queries ────────────────────────────────────────────────────────────────

type LedgerOrder = 'ASC' | 'DESC';

export interface TransactionQueryOptions {
  order?: LedgerOrder;
  direction?: PaginationDirection;
  successful?: boolean | null;
  from?: string | null;
  to?: string | null;
  sourceAccount?: string | null;
}

/** Transactions for a network, paginated by keyset cursor, optionally filtered. */
export async function getTransactions(
  pool: Pool,
  network: string,
  limit: number,
  cursor?: string | null,
  options: TransactionQueryOptions = {}
) {
  const baseOrder = options.order ?? 'DESC';
  const direction = options.direction ?? 'FORWARD';
  const isForward = direction === 'FORWARD';
  const queryOrder = isForward ? baseOrder : (baseOrder === 'DESC' ? 'ASC' : 'DESC');
  const conditions = ['network = $1'];
  const params: unknown[] = [network];

  if (options.successful !== undefined && options.successful !== null) {
    params.push(options.successful);
    conditions.push(`successful = $${params.length}`);
  }
  if (options.from) {
    params.push(options.from);
    conditions.push(`created_at >= $${params.length}::timestamptz`);
  }
  if (options.to) {
    params.push(options.to);
    conditions.push(`created_at <= $${params.length}::timestamptz`);
  }
  if (options.sourceAccount) {
    params.push(options.sourceAccount);
    conditions.push(`source_account = $${params.length}`);
  }
  if (cursor) {
    const condition = cursorCondition(params, KEYSETS.transactions, cursor, direction, baseOrder);
    if (condition) conditions.push(condition);
  }
  params.push(limit);

  const { rows } = await pool.query<TransactionRow>(
    `SELECT ${TRANSACTION_COLUMNS} FROM transactions
     WHERE ${conditions.join(' AND ')}
     ORDER BY ledger ${queryOrder}, hash ${queryOrder}
     LIMIT $${params.length}`,
    params
  );
  const items = rows.map(mapTransaction);
  return isForward ? items : items.reverse();
}

/** Single transaction by hash, or null if not found. */
export async function getTransactionByHash(pool: Pool, network: string, hash: string) {
  const { rows } = await pool.query<TransactionRow>(
    `SELECT ${TRANSACTION_COLUMNS} FROM transactions WHERE hash = $1 AND network = $2`,
    [hash, network]
  );
  return rows[0] ? mapTransaction(rows[0]) : null;
}

/** Exported so the SQL snapshot test can assert the exact statement. */
export const TRANSACTIONS_BY_HASHES_SQL =
  `SELECT ${TRANSACTION_COLUMNS} FROM transactions WHERE hash = ANY($1::text[]) AND network = $2`;

export async function getTransactionsByHashes(pool: Pool, network: string, hashes: readonly string[]) {
  if (hashes.length === 0) return new Map<string, ReturnType<typeof mapTransaction>>();
  const { rows } = await pool.query<TransactionRow>(TRANSACTIONS_BY_HASHES_SQL, [hashes, network]);
  return new Map(rows.map(row => [row.hash, mapTransaction(row)]));
}

/** Operations for a network, paginated by keyset cursor, optionally filtered by account or type. */
export async function getOperations(
  pool: Pool,
  opts: {
    network: string;
    account?: string | null;
    type?: string | null;
    limit: number;
    cursor?: string | null;
    direction?: PaginationDirection;
    order?: LedgerOrder;
  }
) {
  const baseOrder = opts.order ?? 'DESC';
  const direction = opts.direction ?? 'FORWARD';
  const isForward = direction === 'FORWARD';
  const queryOrder = isForward ? baseOrder : (baseOrder === 'DESC' ? 'ASC' : 'DESC');
  const conditions: string[] = [];
  const params: unknown[] = [];

  params.push(opts.network);
  conditions.push(`network = $${params.length}`);

  if (opts.account) {
    params.push(opts.account);
    conditions.push(`source_account = $${params.length}`);
  }
  if (opts.type) {
    params.push(opts.type.toLowerCase());
    conditions.push(`type = $${params.length}`);
  }
  if (opts.cursor) {
    const condition = cursorCondition(params, KEYSETS.operations, opts.cursor, direction, baseOrder);
    if (condition) conditions.push(condition);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(opts.limit);

  const { rows } = await pool.query<OperationRow>(
    `SELECT ${OPERATION_COLUMNS} FROM operations ${where} ORDER BY ledger ${queryOrder}, id ${queryOrder} LIMIT $${params.length}`,
    params
  );
  const items = rows.map(mapOperation);
  return isForward ? items : items.reverse();
}

/** Lifecycle boundaries of the address itself, including accounts already merged away. */
export async function getAccountLifecycle(
  pool: Pool,
  network: string,
  address: string,
  limit: number,
  cursor?: string | null
) {
  // Both Horizon operation types identify the created/deleted address as `account`.
  // Containment can use the existing details GIN index, including historical rows.
  const params: unknown[] = [network, JSON.stringify({ account: address })];
  const after = cursorCondition(params, KEYSETS.accountLifecycle, cursor);
  params.push(limit);
  const { rows } = await pool.query<OperationRow>(
    `SELECT ${OPERATION_COLUMNS} FROM operations
     WHERE network = $1 AND type IN ('create_account', 'account_merge')
       AND details @> $2::jsonb${after ? ` AND ${after}` : ''}
     ORDER BY ledger DESC, id DESC LIMIT $${params.length}`,
    params
  );
  return rows.map(mapOperation);
}

export async function getOperationsByTransactionHash(pool: Pool, network: string, hash: string) {
  const { rows } = await pool.query<OperationRow>(
    `SELECT ${OPERATION_COLUMNS} FROM operations WHERE transaction_hash = $1 AND network = $2 ORDER BY id ASC`,
    [hash, network]
  );
  return rows.map(mapOperation);
}

export async function getOperationsByTransactionHashes(
  pool: Pool,
  network: string,
  hashes: readonly string[]
) {
  if (hashes.length === 0) return new Map<string, ReturnType<typeof mapOperation>[]>();
  const { rows } = await pool.query<OperationRow>(
    `SELECT ${OPERATION_COLUMNS} FROM operations WHERE transaction_hash = ANY($1::text[]) AND network = $2 ORDER BY transaction_hash ASC, id ASC`,
    [hashes, network]
  );
  const byHash = new Map<string, ReturnType<typeof mapOperation>[]>();
  for (const row of rows) {
    const mapped = mapOperation(row);
    const existing = byHash.get(row.transaction_hash);
    if (existing) existing.push(mapped);
    else byHash.set(row.transaction_hash, [mapped]);
  }
  return byHash;
}

/**
 * Ledgers newest first, paginated by keyset on the sequence.
 *
 * The sequence is already the sort key and already unique within a network, so
 * the cursor is a single bound value — no row lookup to find where the previous
 * page stopped.
 */
/** Ledgers for a network, newest first, paginated by keyset cursor. */
export async function getLedgers(
  pool: Pool,
  network: string,
  limit: number,
  cursor?: string | null,
  direction: PaginationDirection = 'FORWARD'
) {
  const isForward = direction === 'FORWARD';
  const queryOrder = isForward ? 'DESC' : 'ASC';
  const params: unknown[] = [network];
  const condition = cursorCondition(params, KEYSETS.ledgers, cursor, direction, 'DESC');
  params.push(limit);

  const { rows } = await pool.query<LedgerRow>(
    `SELECT ${LEDGER_COLUMNS} FROM ledgers WHERE network = $1${condition ? ` AND ${condition}` : ''} ORDER BY sequence ${queryOrder} LIMIT $${params.length}`,
    params
  );
  const items = rows.map(mapLedger);
  return isForward ? items : items.reverse();
}

/** Single ledger by sequence, or null if not found. */
export async function getLedgerBySequence(pool: Pool, network: string, sequence: number) {
  const { rows } = await pool.query<LedgerRow>(
    `SELECT ${LEDGER_COLUMNS} FROM ledgers WHERE sequence = $1 AND network = $2`,
    [sequence, network]
  );
  return rows[0] ? mapLedger(rows[0]) : null;
}

export interface LedgerSequenceRange {
  startLedger: number;
  endLedger: number;
}

export interface LedgerCoverage {
  network: string;
  startLedger: number;
  endLedger: number;
  complete: boolean;
  indexedLedgerCount: number;
  indexedRanges: LedgerSequenceRange[];
  gaps: LedgerSequenceRange[];
}

/** Reports indexed segments and missing intervals within an inclusive request range. */
export async function getLedgerCoverage(
  pool: Pool,
  network: string,
  startLedger: number,
  endLedger: number
): Promise<LedgerCoverage> {
  const { rows } = await pool.query<{
    is_indexed: boolean;
    range_start: string;
    range_end: string;
    indexed_count: string;
  }>(
    `WITH numbered AS (
       SELECT sequence,
              sequence - ROW_NUMBER() OVER (ORDER BY sequence) AS island
       FROM ledgers
       WHERE network = $1 AND sequence BETWEEN $2 AND $3
     ),
     coverage AS (
       SELECT MIN(sequence) AS range_start,
              MAX(sequence) AS range_end,
              COUNT(*)::bigint AS indexed_count
       FROM numbered
       GROUP BY island
     ),
     ordered_coverage AS (
       SELECT range_start,
              range_end,
              indexed_count,
              LAG(range_end) OVER (ORDER BY range_start) AS previous_end
       FROM coverage
     ),
     segments AS (
       SELECT TRUE AS is_indexed, range_start, range_end, indexed_count
       FROM coverage
       UNION ALL
       SELECT FALSE, $2::bigint, MIN(range_start) - 1, 0::bigint
       FROM coverage
       HAVING MIN(range_start) > $2
       UNION ALL
       SELECT FALSE, previous_end + 1, range_start - 1, 0::bigint
       FROM ordered_coverage
       WHERE previous_end IS NOT NULL AND range_start > previous_end + 1
       UNION ALL
       SELECT FALSE, MAX(range_end) + 1, $3::bigint, 0::bigint
       FROM coverage
       HAVING MAX(range_end) < $3
       UNION ALL
       SELECT FALSE, $2::bigint, $3::bigint, 0::bigint
       WHERE NOT EXISTS (SELECT 1 FROM coverage)
     )
     SELECT is_indexed, range_start::text, range_end::text, indexed_count::text
     FROM segments
     ORDER BY range_start, is_indexed DESC`,
    [network, startLedger, endLedger]
  );

  const indexedRanges: LedgerSequenceRange[] = [];
  const gaps: LedgerSequenceRange[] = [];
  let indexedLedgerCount = 0;
  for (const row of rows) {
    const range = { startLedger: Number(row.range_start), endLedger: Number(row.range_end) };
    if (row.is_indexed) {
      indexedRanges.push(range);
      indexedLedgerCount += Number(row.indexed_count);
    } else {
      gaps.push(range);
    }
  }

  return {
    network,
    startLedger,
    endLedger,
    complete: gaps.length === 0,
    indexedLedgerCount,
    indexedRanges,
    gaps,
  };
}

export async function getLedgersBySequences(pool: Pool, network: string, sequences: readonly number[]) {
  if (sequences.length === 0) return new Map<number, ReturnType<typeof mapLedger>>();
  const { rows } = await pool.query<LedgerRow>(
    `SELECT ${LEDGER_COLUMNS} FROM ledgers WHERE sequence = ANY($1::bigint[]) AND network = $2`,
    [sequences, network]
  );
  return new Map(rows.map(row => [Number(row.sequence), mapLedger(row)]));
}

export async function getLatestLedgerFromDb(pool: Pool, network: string) {
  const { rows } = await pool.query<LedgerRow>(
    `SELECT ${LEDGER_COLUMNS} FROM ledgers WHERE network = $1 ORDER BY sequence DESC LIMIT 1`,
    [network]
  );
  return rows[0] ? mapLedger(rows[0]) : null;
}

/**
 * The indexed tip for one network: the highest ledger it has written and when
 * that write happened. `indexerStatus` reports it against Horizon's tip to say
 * how stale the data is — the read that question needs, in one round trip.
 *
 * Read the tip row rather than aggregating `MAX(sequence), MAX(indexed_at)`.
 * The aggregate cannot use the primary key: `MAX(indexed_at)` has no index and
 * makes the planner scan the whole table on every call, which at 2.5M ledgers
 * measured a 734 ms parallel sequential scan. The tip row is also the correct
 * definition of "when that write happened" — a backfill writing an old ledger
 * updates `indexed_at`, and the two maxima need not belong to the same row.
 */
export async function getIndexedTip(
  pool: Pool,
  network: string
): Promise<{ sequence: number | null; indexedAt: string | null }> {
  const { rows } = await pool.query<{ sequence: string | null; indexed_at: Date | null }>(
    'SELECT sequence, indexed_at FROM ledgers WHERE network = $1 ORDER BY sequence DESC LIMIT 1',
    [network]
  );
  const row = rows[0];
  return {
    sequence: row?.sequence == null ? null : Number(row.sequence),
    indexedAt: row?.indexed_at == null ? null : row.indexed_at.toISOString(),
  };
}

/** Latest state of an account from the indexed database, or null if never seen. */
export async function getAccountFromDb(pool: Pool, network: string, address: string) {
  const { rows } = await pool.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE address = $1 AND network = $2`,
    [address, network]
  );
  if (!rows[0]) return null;
  return accountFromRow(rows[0]);
}

/**
 * The most recent stored state of an account at or before `ledger`.
 *
 * Reads `account_state_history`, which the indexer fills on each account
 * refresh (see docs/ACCOUNT_STATE_HISTORY.md). `null` means no stored state
 * exists at or before that ledger: the account was not yet observed, or its
 * history has been pruned. It does not mean the account did not exist.
 */
export async function getAccountAsOfLedgerFromDb(
  pool: Pool,
  network: string,
  address: string,
  ledger: number
) {
  const { rows } = await pool.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM account_state_history
     WHERE address = $1 AND network = $2 AND last_modified_ledger <= $3
     ORDER BY last_modified_ledger DESC
     LIMIT 1`,
    [address, network, ledger]
  );
  if (!rows[0]) return null;
  return accountFromRow(rows[0]);
}

export async function getAccountsFromDb(pool: Pool, network: string, addresses: readonly string[]) {
  if (addresses.length === 0) return new Map<string, ReturnType<typeof mapAccount>>();
  const { rows } = await pool.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE address = ANY($1::text[]) AND network = $2`,
    [addresses, network]
  );
  return new Map(rows.map(row => [row.address, accountFromRow(row)]));
}

/**
 * How `accounts` is ordered, and the keyset each order keysets on.
 *
 * The cursor holds whatever the ordering keysets on, so an order change makes
 * every previously issued cursor unusable — which is why the two orders keyset
 * on different arities and a cursor from one is rejected by the other.
 */
export const ACCOUNT_ORDERS = {
  /** Most recently active first: the order an explorer's leaderboard wants. */
  RECENT_ACTIVITY: {
    orderBy: 'last_modified_ledger DESC, address ASC',
    keyset: KEYSETS.accountsActivity,
    // Accounts can share a ledger, so the address breaks the tie and keeps the
    // walk from looping on the same ledger forever.
    keyOf: (account: { lastModifiedLedger: number; address: string }) =>
      [account.lastModifiedLedger, account.address] as const,
  },
  /** Address order: stable, and the only one that matches a prefix range. */
  ADDRESS: {
    orderBy: 'address ASC',
    keyset: KEYSETS.accountsAddress,
    keyOf: (account: { address: string }) => [account.address] as const,
  },
} as const;

export type AccountOrder = keyof typeof ACCOUNT_ORDERS;

export const ACCOUNT_ORDER_NAMES = Object.keys(ACCOUNT_ORDERS) as AccountOrder[];

function accountFromRow(row: AccountRow) {
  return mapAccount({
    network: row.network,
    address: row.address,
    sequence: row.sequence,
    subentry_count: row.subentry_count,
    last_modified_ledger: Number(row.last_modified_ledger),
    num_sponsored: row.num_sponsored,
    num_sponsoring: row.num_sponsoring,
    balances: row.balances,
    flags: row.flags,
    thresholds: row.thresholds,
  });
}

/**
 * Accounts the indexer has seen, one page at a time.
 *
 * The rows are a last-seen snapshot per address — see `Account` — so this is a
 * listing of *indexed* accounts, not of every account on the network. The two
 * differ enormously: mainnet has billions of accounts and an indexer writes one
 * row per address it sees in the ledgers it has processed, which is also every
 * account with activity worth listing.
 *
 * A cursor from the other order is rejected rather than half-applied, because
 * the two orders have nothing in common to compare against.
 */
/** Indexed accounts paginated by keyset cursor, ordered by recent activity or address. */
export async function getAccounts(
  pool: Pool,
  opts: {
    network: string;
    orderBy?: AccountOrder | null;
    limit: number;
    cursor?: string | null;
    direction?: PaginationDirection;
  }
) {
  const order = ACCOUNT_ORDERS[opts.orderBy ?? 'RECENT_ACTIVITY'] ?? ACCOUNT_ORDERS.RECENT_ACTIVITY;
  const direction = opts.direction ?? 'FORWARD';
  const isForward = direction === 'FORWARD';

  let queryOrderBy: string = order.orderBy;
  if (!isForward) {
    if (opts.orderBy === 'ADDRESS') {
      queryOrderBy = 'address DESC';
    } else {
      queryOrderBy = 'last_modified_ledger ASC, address DESC';
    }
  }

  const params: unknown[] = [opts.network];
  const baseOrder = opts.orderBy === 'ADDRESS' ? 'ASC' : 'DESC';
  const condition = cursorCondition(params, order.keyset, opts.cursor, direction, baseOrder);
  params.push(opts.limit);

  const { rows } = await pool.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts
      WHERE network = $1${condition ? ` AND ${condition}` : ''}
      ORDER BY ${queryOrderBy}
      LIMIT $${params.length}`,
    params
  );
  const items = rows.map(accountFromRow);
  return isForward ? items : items.reverse();
}

export async function getAccountTransactions(pool: Pool, network: string, address: string, limit: number) {
  const { rows } = await pool.query<TransactionRow>(
    `SELECT ${TRANSACTION_COLUMNS} FROM transactions WHERE source_account = $1 AND network = $2 ORDER BY ledger DESC, hash DESC LIMIT $3`,
    [address, network, limit]
  );
  return rows.map(mapTransaction);
}

export async function getAccountOperations(pool: Pool, network: string, address: string, limit: number) {
  const { rows } = await pool.query<OperationRow>(
    `SELECT ${OPERATION_COLUMNS} FROM operations WHERE source_account = $1 AND network = $2 ORDER BY ledger DESC, id DESC LIMIT $3`,
    [address, network, limit]
  );
  return rows.map(mapOperation);
}

/** Contract events for a contract and optional topic filter, paginated by keyset cursor. */
export async function getEventsByContract(
  pool: Pool,
  opts: {
    network: string;
    contractId: string;
    topic?: string | null;
    limit: number;
    cursor?: string | null;
    direction?: PaginationDirection;
    order?: LedgerOrder;
  }
) {
  const baseOrder = opts.order ?? 'DESC';
  const direction = opts.direction ?? 'FORWARD';
  const isForward = direction === 'FORWARD';
  const queryOrder = isForward ? baseOrder : (baseOrder === 'DESC' ? 'ASC' : 'DESC');
  const conditions = ['contract_id = $1'];
  const params: unknown[] = [opts.contractId];

  params.push(opts.network);
  conditions.push(`network = $${params.length}`);

  if (opts.topic) {
    params.push(opts.topic);
    conditions.push(`$${params.length} = ANY(topics)`);
  }
  if (opts.cursor) {
    const condition = cursorCondition(params, KEYSETS.events, opts.cursor, direction, baseOrder);
    if (condition) conditions.push(condition);
  }

  params.push(opts.limit);

  const { rows } = await pool.query<EventRow>(
    `SELECT ${EVENT_COLUMNS} FROM contract_events WHERE ${conditions.join(' AND ')} ORDER BY ledger ${queryOrder}, id ${queryOrder} LIMIT $${params.length}`,
    params
  );
  const items = rows.map(mapEvent);
  return isForward ? items : items.reverse();
}

/**
 * Contract storage entries for one contract, newest change first.
 *
 * Keyset pagination on (last_modified_ledger, key) rather than OFFSET, matching
 * getEventsByContract: the cursor is resolved to its own row's ledger inside the
 * same network, so the next page starts strictly after it. The `key` tiebreaker
 * is required — a contract can have many entries changed in the same ledger,
 * and without it paging would repeat or skip them.
 *
 * Archived entries are included, not filtered out: the whole point of #90 is
 * that a client can see an entry is archived rather than inferring deletion
 * from its absence. A client that only wants live state filters on
 * `state = 'active'` downstream.
 */
export async function getContractStorageEntries(
  pool: Pool,
  opts: {
    network: string;
    contractId: string;
    durability?: string | null;
    keyPrefix?: string | null;
    limit: number;
    cursor?: string | null;
    direction?: PaginationDirection;
  }
) {
  const direction = opts.direction ?? 'FORWARD';
  const isForward = direction === 'FORWARD';
  const queryOrder = isForward ? 'DESC' : 'ASC';
  const cursorOperator = isForward ? '<' : '>';
  const conditions = ['contract_id = $1'];
  const params: unknown[] = [opts.contractId];

  params.push(opts.network);
  conditions.push(`network = $${params.length}`);

  if (opts.durability) {
    params.push(opts.durability.toLowerCase());
    conditions.push(`durability = $${params.length}`);
  }
  if (opts.keyPrefix) {
    // LIKE with an explicit escape character: a prefix containing %, _ or \ is
    // data, not a wildcard, and the escape is what makes the filter mean what it
    // says. `key` is a base64 XDR string, so _ and % are both ordinary
    // characters that must not silently act as wildcards.
    const escaped = opts.keyPrefix.replace(/[\\%_]/g, ch => `\\${ch}`);
    params.push(`${escaped}%`);
    conditions.push(`key LIKE $${params.length} ESCAPE '\\'`);
  }
  if (opts.cursor) {
    params.push(opts.cursor);
    // The cursor's own row is looked up within the same contract and network
    // (network is always $2, pushed second), so the next page starts strictly
    // after it rather than restarting the whole ordering.
    conditions.push(
      `(last_modified_ledger, key) ${cursorOperator} (SELECT last_modified_ledger, key FROM contract_storage_entries WHERE key = $${params.length} AND contract_id = $1 AND network = $2)`
    );
  }

  params.push(opts.limit);

  const { rows } = await pool.query<ContractStorageEntryRow>(
    `SELECT ${CONTRACT_STORAGE_ENTRY_COLUMNS} FROM contract_storage_entries WHERE ${conditions.join(' AND ')} ORDER BY last_modified_ledger ${queryOrder}, key ${queryOrder} LIMIT $${params.length}`,
    params
  );
  const items = rows.map(mapContractStorageEntry);
  return isForward ? items : items.reverse();
}

/** Key-specific Soroban storage changes, newest first, paged by ledger. */
export async function getContractStorageKeyHistory(
  pool: Pool,
  opts: { network: string; contractId: string; key: string; limit: number; cursor?: string | null }
) {
  const conditions = ['network = $1', 'contract_id = $2', 'key = $3'];
  const params: unknown[] = [opts.network, opts.contractId, opts.key];
  if (opts.cursor) {
    if (!/^[1-9]\d*$/.test(opts.cursor) || BigInt(opts.cursor) > 9_223_372_036_854_775_807n) {
      throw new InvalidCursorError('contract storage history cursor must be a positive BIGINT ledger');
    }
    params.push(opts.cursor);
    conditions.push(`last_modified_ledger < $${params.length}::bigint`);
  }
  params.push(opts.limit);

  const { rows } = await pool.query<ContractStorageKeyHistoryRow>(
    `SELECT value, last_modified_ledger, indexed_at
     FROM contract_storage_history
     WHERE ${conditions.join(' AND ')}
     ORDER BY last_modified_ledger DESC
     LIMIT $${params.length}`,
    params
  );
  return rows.map(mapContractStorageKeyHistoryEntry);
}

/**
 * Transactions belonging to one ledger, oldest first.
 *
 * Ordered ascending because a subscriber is replaying the ledger in the order
 * it happened, which is the opposite of every paginated query above.
 */
export async function getTransactionsByLedger(pool: Pool, network: string, ledger: number) {
  const { rows } = await pool.query<TransactionRow>(
    `SELECT ${TRANSACTION_COLUMNS} FROM transactions WHERE ledger = $1 AND network = $2 ORDER BY hash ASC`,
    [ledger, network]
  );
  return rows.map(mapTransaction);
}

/**
 * Operations in one ledger that *touch* `address` — not merely those it
 * submitted.
 *
 * `source_account` alone would miss the case people care about most: being paid.
 * The counterparty fields live in the `details` JSONB, so they are matched
 * there. `account` covers account creation/merge, `funder` covers a sponsored
 * create.
 */
export async function getAccountOperationsInLedger(
  pool: Pool,
  network: string,
  ledger: number,
  address: string
) {
  const { rows } = await pool.query<OperationRow>(
    `SELECT ${OPERATION_COLUMNS} FROM operations
      WHERE ledger = $1
        AND network = $3
        AND ( source_account = $2
           OR details->>'from'    = $2
           OR details->>'to'      = $2
           OR details->>'account' = $2
           OR details->>'funder'  = $2 )
      ORDER BY id ASC`,
    [ledger, address, network]
  );
  return rows.map(mapOperation);
}

export interface LedgerTradeSubscriptionFilter {
  baseAssetCode?: string | null;
  counterAssetCode?: string | null;
  account?: string | null;
}

/**
 * Trades belonging to one indexed ledger (matched via the ledger's close time),
 * ordered ascending by paging_token for real-time subscription replay (#378).
 */
export async function getTradesByLedger(
  pool: Pool,
  network: string,
  ledger: number,
  filter: LedgerTradeSubscriptionFilter = {}
) {
  const conditions: string[] = [
    't.network = $1',
    't.ledger_close_time = (SELECT closed_at FROM ledgers WHERE sequence = $2 AND network = $1)',
  ];
  const params: unknown[] = [network, ledger];

  if (filter.baseAssetCode) {
    params.push(filter.baseAssetCode);
    conditions.push(`t.base_asset_code = $${params.length}`);
  }
  if (filter.counterAssetCode) {
    params.push(filter.counterAssetCode);
    conditions.push(`t.counter_asset_code = $${params.length}`);
  }
  if (filter.account) {
    params.push(filter.account);
    conditions.push(`(t.base_account = $${params.length} OR t.counter_account = $${params.length})`);
  }

  const prefixedCols = TRADE_COLUMNS.split(',')
    .map((c) => `t.${c.trim()}`)
    .join(', ');
  const { rows } = await pool.query<TradeRow>(
    `SELECT ${prefixedCols} FROM trades t WHERE ${conditions.join(' AND ')} ORDER BY t.paging_token ASC`,
    params
  );
  return rows.map(mapTrade);
}

export interface LedgerContractEventSubscriptionFilter {
  contractId?: string | null;
  type?: string | null;
}

/**
 * Soroban contract events emitted in one ledger, ordered ascending by id for
 * real-time subscription replay (#378).
 */
export async function getContractEventsByLedger(
  pool: Pool,
  network: string,
  ledger: number,
  filter: LedgerContractEventSubscriptionFilter = {}
) {
  const conditions: string[] = ['network = $1', 'ledger = $2'];
  const params: unknown[] = [network, ledger];

  if (filter.contractId) {
    params.push(filter.contractId);
    conditions.push(`contract_id = $${params.length}`);
  }
  if (filter.type) {
    params.push(filter.type);
    conditions.push(`type = $${params.length}`);
  }

  const { rows } = await pool.query<EventRow>(
    `SELECT ${EVENT_COLUMNS} FROM contract_events WHERE ${conditions.join(' AND ')} ORDER BY id ASC`,
    params
  );
  return rows.map(mapEvent);
}

export interface TradeRow {
  id: string;
  paging_token: string;
  ledger_close_time: Date;
  trade_type: string;
  base_account: string;
  base_amount: string;
  base_asset_type: string;
  base_asset_code: string | null;
  base_asset_issuer: string | null;
  base_offer_id: string | null;
  counter_account: string | null;
  counter_amount: string;
  counter_asset_type: string;
  counter_asset_code: string | null;
  counter_asset_issuer: string | null;
  counter_offer_id: string | null;
  base_is_seller: boolean | null;
  price_n: string | null;
  price_d: string | null;
  price: string | null;
  network: string;
}

/** Convert TradeRow (database snake_case) to GraphQL camelCase Trade shape. */
export function mapTrade(row: TradeRow) {
  return {
    id: row.id,
    pagingToken: row.paging_token,
    ledgerCloseTime: row.ledger_close_time.toISOString(),
    tradeType: row.trade_type,
    baseAccount: row.base_account,
    baseAmount: row.base_amount,
    baseAssetType: row.base_asset_type,
    baseAssetCode: row.base_asset_code,
    baseAssetIssuer: row.base_asset_issuer,
    baseOfferId: row.base_offer_id,
    counterAccount: row.counter_account,
    counterAmount: row.counter_amount,
    counterAssetType: row.counter_asset_type,
    counterAssetCode: row.counter_asset_code,
    counterAssetIssuer: row.counter_asset_issuer,
    counterOfferId: row.counter_offer_id,
    baseIsSeller: row.base_is_seller,
    price: row.price,
    priceNumerator: row.price_n,
    priceDenominator: row.price_d,
  };
}

export interface TradeFilter {
  baseAsset?: { assetType?: string | null; assetCode?: string | null; assetIssuer?: string | null };
  counterAsset?: { assetType?: string | null; assetCode?: string | null; assetIssuer?: string | null };
  account?: string | null;
  limit?: number;
  cursor?: string | null;
  order?: 'ASC' | 'DESC';
}

export async function getTradesFromDb(
  pool: Pool,
  network: string,
  filter: TradeFilter = {}
) {
  const limit = Math.min(filter.limit ?? 20, 100);
  const order = filter.order === 'ASC' ? 'ASC' : 'DESC';
  const conditions = ['network = $1'];
  const params: unknown[] = [network];

  if (filter.account) {
    params.push(filter.account);
    const pos = params.length;
    conditions.push(`(base_account = $${pos} OR counter_account = $${pos})`);
  }

  if (filter.baseAsset) {
    if (filter.baseAsset.assetType) {
      params.push(filter.baseAsset.assetType);
      conditions.push(`base_asset_type = $${params.length}`);
    }
    if (filter.baseAsset.assetCode) {
      params.push(filter.baseAsset.assetCode);
      conditions.push(`base_asset_code = $${params.length}`);
    }
    if (filter.baseAsset.assetIssuer) {
      params.push(filter.baseAsset.assetIssuer);
      conditions.push(`base_asset_issuer = $${params.length}`);
    }
  }

  if (filter.counterAsset) {
    if (filter.counterAsset.assetType) {
      params.push(filter.counterAsset.assetType);
      conditions.push(`counter_asset_type = $${params.length}`);
    }
    if (filter.counterAsset.assetCode) {
      params.push(filter.counterAsset.assetCode);
      conditions.push(`counter_asset_code = $${params.length}`);
    }
    if (filter.counterAsset.assetIssuer) {
      params.push(filter.counterAsset.assetIssuer);
      conditions.push(`counter_asset_issuer = $${params.length}`);
    }
  }

  const cursorClause = cursorCondition(params, KEYSETS.trades, filter.cursor);
  if (cursorClause) {
    conditions.push(cursorClause);
  }

  params.push(limit);
  const limitPos = params.length;

  const sql = `
    SELECT ${TRADE_COLUMNS} FROM trades
    WHERE ${conditions.join(' AND ')}
    ORDER BY ledger_close_time ${order}, id ${order}
    LIMIT $${limitPos}
  `;

  const { rows } = await pool.query<TradeRow>(sql, params);
  return rows.map(mapTrade);
}

interface OrderBookLevelRow {
  price: string;
  amount: string;
  offer_count: number;
}

export async function getOrderBookFromDb(
  pool: Pool,
  network: string,
  baseAsset: string,
  counterAsset: string,
  depth: number
) {
  const parseAsset = (asset: string) => {
    if (asset === 'XLM') return { type: 'native', code: null, issuer: null };
    const [code, issuer] = asset.split(':');
    return { type: 'credit_alphanum12', code, issuer };
  };

  const base = parseAsset(baseAsset);
  const counter = parseAsset(counterAsset);

  const query = `
    SELECT
      price,
      SUM(CAST(base_amount AS NUMERIC)) as amount,
      COUNT(*) as offer_count
    FROM trades
    WHERE network = $1
      AND base_asset_type = $2
      AND COALESCE(base_asset_code, '') = COALESCE($3, '')
      AND COALESCE(base_asset_issuer, '') = COALESCE($4, '')
      AND counter_asset_type = $5
      AND COALESCE(counter_asset_code, '') = COALESCE($6, '')
      AND COALESCE(counter_asset_issuer, '') = COALESCE($7, '')
    GROUP BY price
    ORDER BY CAST(price AS NUMERIC) DESC
    LIMIT $8
  `;

  const params = [
    network,
    base.type,
    base.code,
    base.issuer,
    counter.type,
    counter.code,
    counter.issuer,
    depth,
  ];

  const result = await pool.query<OrderBookLevelRow>(query, params);

  const levels = result.rows.map(row => ({
    price: row.price,
    amount: row.amount,
    offerCount: row.offer_count,
  }));

  return {
    bids: levels.slice(0, Math.floor(levels.length / 2)),
    asks: levels.slice(Math.floor(levels.length / 2)),
  };
}

interface PriceCandleRow {
  time: Date;
  open: string | null;
  high: string | null;
  low: string | null;
  close: string | null;
  volume: string;
}

export async function getPriceHistoryFromDb(
  pool: Pool,
  network: string,
  baseAsset: string,
  counterAsset: string,
  fromTime: Date,
  toTime: Date,
  bucketSeconds: number
) {
  const parseAsset = (asset: string) => {
    if (asset === 'XLM') return { type: 'native', code: null, issuer: null };
    const [code, issuer] = asset.split(':');
    return { type: 'credit_alphanum12', code, issuer };
  };

  const base = parseAsset(baseAsset);
  const counter = parseAsset(counterAsset);

  const query = `
    WITH buckets AS (
      SELECT generate_series(
        date_trunc('second', $1::timestamptz),
        date_trunc('second', $2::timestamptz),
        ($3::INTEGER || ' seconds')::interval
      ) as bucket_time
    ),
    trades_in_range AS (
      SELECT
        date_trunc('second', ledger_close_time + ($3::INTEGER || ' seconds')::interval *
          EXTRACT(EPOCH FROM ledger_close_time - $1::timestamptz) / $3) as bucket,
        FIRST_VALUE(CAST(price AS NUMERIC)) OVER (ORDER BY ledger_close_time) as open_price,
        MAX(CAST(price AS NUMERIC)) as high_price,
        MIN(CAST(price AS NUMERIC)) as low_price,
        LAST_VALUE(CAST(price AS NUMERIC)) OVER (ORDER BY ledger_close_time
          ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) as close_price,
        SUM(CAST(base_amount AS NUMERIC)) as total_volume
      FROM trades
      WHERE network = $4
        AND base_asset_type = $5
        AND COALESCE(base_asset_code, '') = COALESCE($6, '')
        AND COALESCE(base_asset_issuer, '') = COALESCE($7, '')
        AND counter_asset_type = $8
        AND COALESCE(counter_asset_code, '') = COALESCE($9, '')
        AND COALESCE(counter_asset_issuer, '') = COALESCE($10, '')
        AND ledger_close_time >= $1
        AND ledger_close_time < $2
      GROUP BY bucket
    )
    SELECT
      b.bucket_time as time,
      t.open_price as open,
      t.high_price as high,
      t.low_price as low,
      t.close_price as close,
      COALESCE(t.total_volume, 0) as volume
    FROM buckets b
    LEFT JOIN trades_in_range t ON b.bucket_time = t.bucket
    ORDER BY b.bucket_time ASC
  `;

  const params = [
    fromTime,
    toTime,
    bucketSeconds,
    network,
    base.type,
    base.code,
    base.issuer,
    counter.type,
    counter.code,
    counter.issuer,
  ];

  const result = await pool.query<PriceCandleRow>(query, params);

  return result.rows.map(row => ({
    time: row.time.toISOString(),
    open: row.open?.toString() ?? null,
    high: row.high?.toString() ?? null,
    low: row.low?.toString() ?? null,
    close: row.close?.toString() ?? null,
    volume: row.volume?.toString() ?? '0',
  }));
}

interface LiquidityPoolRow {
  pool_id: string;
  asset_a: string;
  asset_b: string;
  fee_bp: number;
  reserve_a: string;
  reserve_b: string;
  total_shares: string;
  network: string;
}

interface LiquidityPoolShareRow extends LiquidityPoolRow {
  shares: string | null;
}

function mapLiquidityPool(row: LiquidityPoolRow) {
  return {
    id: row.pool_id,
    assetA: row.asset_a,
    assetB: row.asset_b,
    fee: row.fee_bp,
    reserveA: row.reserve_a,
    reserveB: row.reserve_b,
    totalShares: row.total_shares,
  };
}

export async function getLiquidityPoolsFromDb(
  pool: Pool,
  network: string,
  limit: number,
  cursor: string | null
) {
  const conditions = ['network = $1'];
  const params: unknown[] = [network];

  const cursorClause = cursorCondition(params, KEYSETS.liquidityPools, cursor);
  if (cursorClause) {
    conditions.push(cursorClause);
  }

  params.push(limit);

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const query = `
    SELECT pool_id, asset_a, asset_b, fee_bp, reserve_a, reserve_b, total_shares, network
    FROM liquidity_pools
    ${whereClause}
    ORDER BY reserve_a DESC, reserve_b DESC, pool_id
    LIMIT $${params.length}
  `;

  const result = await pool.query<LiquidityPoolRow>(query, params);
  return result.rows.map(mapLiquidityPool);
}

export async function getLiquidityPoolFromDb(
  pool: Pool,
  network: string,
  poolId: string
) {
  const query = `
    SELECT pool_id, asset_a, asset_b, fee_bp, reserve_a, reserve_b, total_shares, network
    FROM liquidity_pools
    WHERE network = $1 AND pool_id = $2
  `;

  const result = await pool.query<LiquidityPoolRow>(query, [network, poolId]);
  return result.rows[0] ? mapLiquidityPool(result.rows[0]) : null;
}

export async function getAccountLiquidityPoolsFromDb(
  pool: Pool,
  network: string,
  account: string,
  limit: number,
  cursor: string | null
) {
  const conditions = ['lp.network = $1', 'lps.account = $2', 'lps.shares > 0'];
  const params: unknown[] = [network, account];

  const cursorClause = cursorCondition(params, KEYSETS.liquidityPools, cursor);
  if (cursorClause) {
    conditions.push(cursorClause);
  }

  params.push(limit);

  const whereClause = conditions.join(' AND ');
  const query = `
    SELECT
      lp.pool_id, lp.asset_a, lp.asset_b, lp.fee_bp, lp.reserve_a, lp.reserve_b,
      lp.total_shares, lp.network, lps.shares
    FROM liquidity_pools lp
    JOIN liquidity_pool_shares lps ON lp.pool_id = lps.pool_id AND lp.network = lps.network
    WHERE ${whereClause}
    ORDER BY lps.shares DESC, lp.pool_id
    LIMIT $${params.length}
  `;

  const result = await pool.query<LiquidityPoolShareRow>(query, params);
  return result.rows.map(row => ({
    ...mapLiquidityPool(row),
    accountShares: row.shares ?? null,
  }));
}

export async function getTableCountEstimateOrExact(
  pool: Pool,
  tableName: string,
  network: string,
  options: { whereClause?: string; params?: unknown[]; affordableThreshold?: number } = {}
): Promise<TotalCount> {
  const affordableThreshold = options.affordableThreshold ?? 5000;
  if (options.whereClause && options.whereClause !== 'network = $1') {
    const sql = `SELECT COUNT(*)::bigint AS count FROM ${tableName} WHERE ${options.whereClause}`;
    const { rows } = await pool.query<{ count: string }>(sql, options.params ?? [network]);
    return {
      value: parseInt(rows[0]?.count ?? '0', 10),
      precision: CountPrecision.EXACT,
      isEstimate: false,
    };
  }

  if (tableName === 'ledgers') {
    const { rows } = await pool.query<{ count: string }>(
      'SELECT COUNT(*)::bigint AS count FROM ledgers WHERE network = $1',
      [network]
    );
    return {
      value: parseInt(rows[0]?.count ?? '0', 10),
      precision: CountPrecision.EXACT,
      isEstimate: false,
    };
  }

  const { rows: metaRows } = await pool.query<{ reltuples: string }>(
    'SELECT reltuples::bigint FROM pg_class WHERE relname = $1',
    [tableName]
  );
  const estimate = parseInt(metaRows[0]?.reltuples ?? '0', 10);
  if (estimate >= 0 && estimate < affordableThreshold) {
    const { rows } = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::bigint AS count FROM ${tableName} WHERE network = $1`,
      [network]
    );
    return {
      value: parseInt(rows[0]?.count ?? '0', 10),
      precision: CountPrecision.EXACT,
      isEstimate: false,
    };
  }

  return {
    value: Math.max(0, estimate),
    precision: CountPrecision.ESTIMATE,
    isEstimate: true,
  };
}

// ─── Signers & Sponsorship (#226) ────────────────────────────────────────────

export interface SignerRow {
  key: string;
  type: string;
  weight: number;
}

export async function getAccountSigners(
  pool: Pool,
  network: string,
  address: string
): Promise<SignerRow[]> {
  const { rows } = await pool.query<SignerRow>(
    `SELECT key, type, weight FROM account_signers
     WHERE network = $1 AND account_address = $2
     ORDER BY weight DESC, key ASC`,
    [network, address]
  );
  return rows;
}

export async function getSponsoredAccounts(
  pool: Pool,
  network: string,
  sponsorAddress: string,
  limit: number
): Promise<ReturnType<typeof mapAccount>[]> {
  const { rows } = await pool.query(
    `SELECT a.address, a.network, a.sequence, a.subentry_count, a.last_modified_ledger,
            a.num_sponsored, a.num_sponsoring, a.balances, a.flags, a.thresholds
     FROM accounts a
     JOIN sponsorships s ON s.sponsored_id = a.address AND s.network = a.network
     WHERE s.sponsor = $1 AND s.network = $2
     ORDER BY a.address ASC
     LIMIT $3`,
    [sponsorAddress, network, limit]
  );
  return rows.map((row) =>
    mapAccount({
      network: row.network,
      address: row.address,
      sequence: row.sequence,
      subentry_count: row.subentry_count,
      last_modified_ledger: row.last_modified_ledger,
      num_sponsored: row.num_sponsored,
      num_sponsoring: row.num_sponsoring,
      balances: row.balances,
      flags: row.flags,
      thresholds: row.thresholds,
    })
  );
}

export async function getSponsoredAccountsPage(
  pool: Pool,
  network: string,
  sponsorAddress: string,
  limit: number,
  cursor?: string | null
): Promise<ReturnType<typeof mapAccount>[]> {
  const conditions = ['s.sponsor = $1', 's.network = $2'];
  const params: unknown[] = [sponsorAddress, network];

  const afterCursor = cursorCondition(params, KEYSETS.sponsoredAccountsPage, cursor, 'FORWARD', 'ASC');
  if (afterCursor) conditions.push(afterCursor);

  params.push(limit);

  const { rows } = await pool.query(
    `SELECT a.address, a.network, a.sequence, a.subentry_count, a.last_modified_ledger,
            a.num_sponsored, a.num_sponsoring, a.balances, a.flags, a.thresholds
     FROM accounts a
     JOIN sponsorships s ON s.sponsored_id = a.address AND s.network = a.network
     WHERE ${conditions.join(' AND ')}
     ORDER BY a.address ASC
     LIMIT ${params.length}`,
    params
  );
  return rows.map((row) =>
    mapAccount({
      network: row.network,
      address: row.address,
      sequence: row.sequence,
      subentry_count: row.subentry_count,
      last_modified_ledger: row.last_modified_ledger,
      num_sponsored: row.num_sponsored,
      num_sponsoring: row.num_sponsoring,
      balances: row.balances,
      flags: row.flags,
      thresholds: row.thresholds,
    })
  );
}

// ─── Contracts & Deployments (#227) ──────────────────────────────────────────

export interface ContractDeploymentRow {
  contract_id: string;
  deployer: string;
  wasm_hash: string;
  deployed_ledger: number;
  deployed_at: string;
  registration?: RegistryRegistrationRow | null;
}

export interface RegistryRegistrationRow {
  name: string;
  categories: string[];
  stake: string;
  verification: string | null;
  active: boolean;
}

export async function getContractDeployment(
  pool: Pool,
  network: string,
  contractId: string
): Promise<ContractDeploymentRow | null> {
  const { rows } = await pool.query<ContractDeploymentRow>(
    `SELECT d.contract_id, d.deployer, d.wasm_hash, d.deployed_ledger, d.deployed_at,
            r.name AS registration_name, r.categories AS registration_categories,
            r.stake AS registration_stake, r.verification AS registration_verification,
            r.active AS registration_active
     FROM contract_deployments d
     LEFT JOIN registry_registrations r ON r.network = d.network AND r.contract_id = d.contract_id
     WHERE d.network = $1 AND d.contract_id = $2`,
    [network, contractId]
  );
  const row = rows[0];
  return row ? withRegistration(row as ContractDeploymentRow & Record<string, unknown>) : null;
}

function withRegistration(row: ContractDeploymentRow & Record<string, unknown>): ContractDeploymentRow {
  return { ...row, registration: row.registration_name ? {
    name: row.registration_name as string,
    categories: (row.registration_categories as string[]) ?? [],
    stake: String(row.registration_stake ?? 0),
    verification: row.registration_verification as string | null,
    active: Boolean(row.registration_active),
  } : null };
}

export async function getRegistryActivity(pool: Pool, network: string, limit: number, cursor?: number, type?: string | null) {
  const params: unknown[] = [network];
  const where = ['network = $1'];
  if (type) { params.push(type); where.push(`type = $${params.length}`); }
  if (cursor) { params.push(cursor); where.push(`id < $${params.length}`); }
  params.push(limit);
  const { rows } = await pool.query(`SELECT id, contract_id, type, ledger, transaction_hash, details
    FROM registry_activity WHERE ${where.join(' AND ')} ORDER BY ledger DESC, id DESC LIMIT $${params.length}`, params);
  return rows;
}

export async function getContracts(
  pool: Pool,
  network: string,
  limit: number,
  cursor?: string
): Promise<ContractDeploymentRow[]> {
  const conditions = ['network = $1'];
  const params: unknown[] = [network];
  if (cursor) {
    params.push(cursor);
    conditions.push(`deployed_ledger < $${params.length}`);
  }
  params.push(limit);
  const { rows } = await pool.query<ContractDeploymentRow>(
    `SELECT d.contract_id, d.deployer, d.wasm_hash, d.deployed_ledger, d.deployed_at,
       r.name AS registration_name, r.categories AS registration_categories, r.stake AS registration_stake,
       r.verification AS registration_verification, r.active AS registration_active
     FROM contract_deployments d LEFT JOIN registry_registrations r
       ON r.network=d.network AND r.contract_id=d.contract_id
     WHERE d.${conditions.join(' AND d.').replace('d.network', 'network')}
     ORDER BY deployed_ledger DESC
     LIMIT $${params.length}`,
    params
  );
  return rows.map(row => withRegistration(row as ContractDeploymentRow & Record<string, unknown>));
}

export async function getContractsPage(
  pool: Pool,
  network: string,
  limit: number,
  cursor?: string | null
): Promise<ContractDeploymentRow[]> {
  const conditions = ['network = $1'];
  const params: unknown[] = [network];
  const afterCursor = cursorCondition(params, KEYSETS.contractsPage, cursor, 'FORWARD', 'DESC');
  if (afterCursor) conditions.push(afterCursor);
  params.push(limit);

  const { rows } = await pool.query<ContractDeploymentRow>(
    `SELECT d.contract_id, d.deployer, d.wasm_hash, d.deployed_ledger, d.deployed_at,
       r.name AS registration_name, r.categories AS registration_categories, r.stake AS registration_stake,
       r.verification AS registration_verification, r.active AS registration_active
     FROM contract_deployments d LEFT JOIN registry_registrations r
       ON r.network=d.network AND r.contract_id=d.contract_id
     WHERE d.${conditions.join(' AND d.').replace('d.network', 'network')}
     ORDER BY deployed_ledger DESC, contract_id DESC
     LIMIT $${params.length}`,
    params
  );
  return rows.map(row => withRegistration(row as ContractDeploymentRow & Record<string, unknown>));
}

export async function getSharedWasmContracts(
  pool: Pool,
  network: string,
  wasmHash: string,
  excludeContractId: string,
  limit: number
): Promise<ContractDeploymentRow[]> {
  const { rows } = await pool.query<ContractDeploymentRow>(
    `SELECT contract_id, deployer, wasm_hash, deployed_ledger, deployed_at
     FROM contract_deployments
     WHERE network = $1 AND wasm_hash = $2 AND contract_id != $3
     ORDER BY deployed_ledger DESC
     LIMIT $4`,
    [network, wasmHash, excludeContractId, limit]
  );
  return rows;
}

// ─── Network Statistics (#228) ───────────────────────────────────────────────

export interface NetworkStatsBucketRow {
  bucket_start: string;
  transaction_count: number;
  operation_count: number;
  active_accounts: number;
  total_volume: string;
}

export async function getNetworkStats(
  pool: Pool,
  network: string,
  startTime: string,
  endTime: string,
  granularity: string,
  limit: number
): Promise<NetworkStatsBucketRow[]> {
  const { rows } = await pool.query<NetworkStatsBucketRow>(
    `SELECT
       bucket_start,
       transaction_count,
       operation_count,
       active_accounts,
       total_volume::text AS total_volume
     FROM activity_rollups
     WHERE network = $1 AND granularity = $2
       AND bucket_start >= $3 AND bucket_start < $4
     ORDER BY bucket_start ASC
     LIMIT $5`,
    [network, granularity, startTime, endTime, limit]
  );
  return rows;
}

// ─── Activity Rollups (#229) ─────────────────────────────────────────────────

export interface ActivityRollupRow {
  bucket_start: string;
  granularity: string;
  network: string;
  transaction_count: number;
  operation_count: number;
  active_accounts: number;
  total_volume: string;
}

export async function getActivityRollups(
  pool: Pool,
  network: string,
  granularity: string,
  startTime: string,
  endTime: string,
  limit: number
): Promise<ActivityRollupRow[]> {
  const { rows } = await pool.query<ActivityRollupRow>(
    `SELECT
       bucket_start, granularity, network,
       transaction_count, operation_count, active_accounts,
       total_volume::text AS total_volume
     FROM activity_rollups
     WHERE network = $1 AND granularity = $2
       AND bucket_start >= $3 AND bucket_start < $4
     ORDER BY bucket_start ASC
     LIMIT $5`,
    [network, granularity, startTime, endTime, limit]
  );
  return rows;
}

export async function getRollupConsistency(
  pool: Pool,
  network: string,
  granularity: string,
  bucketStart: string
): Promise<{ rollupCount: number; baseCount: number; matches: boolean }> {
  const { rows: rollupRows } = await pool.query<{ transaction_count: string }>(
    `SELECT transaction_count::text FROM activity_rollups
     WHERE network = $1 AND granularity = $2 AND bucket_start = $3`,
    [network, granularity, bucketStart]
  );
  const { rows: baseRows } = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM transactions
     WHERE network = $1 AND created_at >= $2
       AND created_at < $2::timestamptz + CASE WHEN $3 = 'day' THEN INTERVAL '1 day' ELSE INTERVAL '1 hour' END`,
    [network, bucketStart, granularity]
  );
  const rollupCount = parseInt(rollupRows[0]?.transaction_count ?? '0', 10);
  const baseCount = parseInt(baseRows[0]?.count ?? '0', 10);
  return { rollupCount, baseCount, matches: rollupCount === baseCount };
}
