import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import {
  getAccountAsOfLedgerFromDb,
  getAccountLiquidityPoolsFromDb,
  getSponsoredAccountsPage,
  getAccountOperationsInLedger,
  getAccountLifecycle,
  getTableCountEstimateOrExact,
  getTradesFromDb,
  getTransactions,
  getAccountTransactions,
  getOperations,
  getOperationsByTransactionHash,
  getAccountOperations,
  getLedgers,
  getLedgerBySequence,
  getAccounts,
  getAccountsFromDb,
  getEventsByContract,
  getContractStorageEntries,
  getActivityRollups,
  getRollupConsistency,
  getTransactionsByLedger,
  getTransactionsByHashes,
  TRANSACTIONS_BY_HASHES_SQL,
  getLatestLedgerFromDb,
  getPriceHistoryFromDb,
  getLiquidityPoolsFromDb,
  getLiquidityPoolFromDb,
} from './db';
import { getOperationsByAsset, searchTransactions } from './search';
import { getTopAccountsByActivity } from './topAccounts';
import { getTokenTransfers } from './tokenTransfers';
import { encodeCursor } from './pagination';

const SNAPSHOTS_DIR = join(__dirname, '__snapshots__');
const SNAPSHOTS_FILE = join(SNAPSHOTS_DIR, 'sql_queries.json');
const SHOULD_UPDATE = process.env.UPDATE_SQL_SNAPSHOTS === 'true' || process.env.UPDATE_SNAPSHOTS === '1';

let snapshots: Record<string, { sql: string; paramCount: number }> = {};
let modified = false;

before(() => {
  if (existsSync(SNAPSHOTS_FILE)) {
    try {
      snapshots = JSON.parse(readFileSync(SNAPSHOTS_FILE, 'utf8'));
    } catch {
      snapshots = {};
    }
  }
});

after(() => {
  if (modified && SHOULD_UPDATE) {
    if (!existsSync(SNAPSHOTS_DIR)) mkdirSync(SNAPSHOTS_DIR, { recursive: true });
    // Sort keys alphabetically for stable formatting
    const sorted = Object.keys(snapshots).sort().reduce<Record<string, { sql: string; paramCount: number }>>((acc, key) => {
      acc[key] = snapshots[key]!;
      return acc;
    }, {});
    writeFileSync(SNAPSHOTS_FILE, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
  }
});

function fakePool(): {
  pool: Pool;
  getLastQuery: () => { sql: string; params: unknown[] };
  getQueries: () => { sql: string; params: unknown[] }[];
} {
  const queries: { sql: string; params: unknown[] }[] = [];
  let lastQuery = { sql: '', params: [] as unknown[] };
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      lastQuery = { sql: sql.replace(/\s+/g, ' ').trim(), params };
      queries.push(lastQuery);
      return { rows: [] };
    },
  } as unknown as Pool;
  return { pool, getLastQuery: () => lastQuery, getQueries: () => queries };
}

function verifySqlSnapshot(testName: string, sql: string, params: unknown[]) {
  const normalizedSql = sql.replace(/\s+/g, ' ').trim();
  const entry = { sql: normalizedSql, paramCount: params.length };

  if (SHOULD_UPDATE) {
    snapshots[testName] = entry;
    modified = true;
    return;
  }

  const existing = snapshots[testName];
  if (!existing) {
    if (!existsSync(SNAPSHOTS_FILE)) {
      // If snapshot file doesn't exist at all yet, record initial snapshot
      snapshots[testName] = entry;
      modified = true;
      return;
    }
    throw new Error(
      `No snapshot found for query "${testName}".\n` +
      `If this is a newly added query, accept it by running:\n` +
      `  npm run test:sql-snapshots:update\n` +
      `or with: UPDATE_SQL_SNAPSHOTS=true node --test src/sqlSnapshots.test.ts`
    );
  }

  if (existing.sql !== normalizedSql || existing.paramCount !== params.length) {
    assert.strictEqual(
      normalizedSql,
      existing.sql,
      `Generated SQL for "${testName}" has changed.\n` +
      `Expected:\n  ${existing.sql}\n` +
      `Received:\n  ${normalizedSql}\n\n` +
      `If this SQL change is intentional, accept it by running:\n` +
      `  npm run test:sql-snapshots:update\n` +
      `or with: UPDATE_SQL_SNAPSHOTS=true node --test src/sqlSnapshots.test.ts\n`
    );
  }
}

// ─── Transactions SQL Snapshots ──────────────────────────────────────────────

test('SQL snapshot: getTransactions default query', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTransactions(pool, 'mainnet', 20);
  const q = getLastQuery();
  verifySqlSnapshot('getTransactions_default', q.sql, q.params);
});

test('SQL snapshot: getTransactions filtered (successful, from, to, sourceAccount)', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTransactions(pool, 'mainnet', 20, null, {
    successful: true,
    from: '2026-01-01T00:00:00Z',
    to: '2026-01-02T00:00:00Z',
    sourceAccount: 'GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ',
    order: 'DESC',
  });
  const q = getLastQuery();
  verifySqlSnapshot('getTransactions_filtered', q.sql, q.params);
});

test('SQL snapshot: getTransactions paginated forward', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTransactions(pool, 'mainnet', 20, encodeCursor('transactions', [500, 'hash123']), {
    direction: 'FORWARD',
    order: 'DESC',
  });
  const q = getLastQuery();
  verifySqlSnapshot('getTransactions_forward', q.sql, q.params);
});

test('SQL snapshot: getTransactions paginated backward', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTransactions(pool, 'mainnet', 20, encodeCursor('transactions', [500, 'hash123']), {
    direction: 'BACKWARD',
    order: 'DESC',
  });
  const q = getLastQuery();
  verifySqlSnapshot('getTransactions_backward', q.sql, q.params);
});

test('SQL snapshot: getTransactions ascending order', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTransactions(pool, 'mainnet', 20, encodeCursor('transactions', [500, 'hash123']), {
    order: 'ASC',
  });
  const q = getLastQuery();
  verifySqlSnapshot('getTransactions_ascending', q.sql, q.params);
});

// ─── Account Transactions SQL Snapshots ──────────────────────────────────────

test('SQL snapshot: getAccountTransactions representative arguments', async () => {
  const { pool, getLastQuery } = fakePool();
  const address = 'GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ';
  await getAccountTransactions(pool, 'mainnet', address, 20);
  const q = getLastQuery();

  assert.deepEqual(q.params, [address, 'mainnet', 20]);
  assert.match(q.sql, /WHERE source_account = \$1 AND network = \$2/);
  assert.doesNotMatch(q.sql, /mainnet|GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ/i);
  assert.doesNotMatch(q.sql, /\bOFFSET\b/i);
  assert.match(q.sql, /\bLIMIT \$3\b/);

  verifySqlSnapshot('getAccountTransactions_representative', q.sql, q.params);
});
test('SQL snapshot: getAccountOperations representative arguments', async () => {
  const { pool, getLastQuery } = fakePool();
  const address = 'GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ';
  await getAccountOperations(pool, 'mainnet', address, 20);
  const q = getLastQuery();
  assert.deepEqual(q.params, [address, 'mainnet', 20]);
  assert.match(q.sql, /WHERE source_account = \$1 AND network = \$2/);
  // Same-ledger rows need a primary-key tiebreaker for deterministic paging.
  assert.match(q.sql, /ORDER BY ledger DESC, id DESC/);
  assert.match(q.sql, /\bLIMIT \$3\b/);
  verifySqlSnapshot('getAccountOperations_representative', q.sql, q.params);
});

// ─── Transactions By Hashes SQL Snapshots ───────────────────────────────────
// getTransactionsByHashes backs the transaction DataLoader. It takes no optional
// filters: the network and the batch of hashes are its only inputs, so the
// snapshots cover a multi-hash batch, a single-hash batch on another network,
// and the empty batch, which must not reach the database at all.

const TX_HASH_A = '3389e9f0f1a65f19736cacf544c2e825313e8447f569233bb8db39aa607c8889';
const TX_HASH_B = 'b9d0b2292c4e09e8eb22d036171491e87b8d2086bf8b265874c8d182cb9c9020';

test('SQL snapshot: getTransactionsByHashes default query', async () => {
  const { pool, getQueries } = fakePool();
  const hashes = [TX_HASH_A, TX_HASH_B];
  await getTransactionsByHashes(pool, 'mainnet', hashes);
  const queries = getQueries();
  // One round trip for the whole batch.
  assert.strictEqual(queries.length, 1);
  const q = queries[0]!;
  verifySqlSnapshot('getTransactionsByHashes_default', q.sql, q.params);

  // The snapshot records the parameter count; pin the order too, so swapping
  // the hashes and network parameters fails even though the count is unchanged.
  assert.deepStrictEqual(q.params, [hashes, 'mainnet']);
  assert.strictEqual(q.sql, TRANSACTIONS_BY_HASHES_SQL.replace(/\s+/g, ' ').trim());
  // The network is a bound parameter that scopes every lookup, so a hash
  // indexed on another network never matches.
  assert.ok(q.params.includes('mainnet'), 'network must be passed as a parameter');
  assert.match(q.sql, /WHERE hash = ANY\(\$1::text\[\]\) AND network = \$2$/);
  assert.ok(!q.sql.includes('mainnet'), 'network must be a bound parameter');
  for (const hash of hashes) {
    assert.ok(!q.sql.includes(hash), 'hashes must be a bound parameter');
  }
  // A batch lookup by key: no pagination at all.
  assert.doesNotMatch(q.sql, /\b(OFFSET|LIMIT)\b/i);
});

test('SQL snapshot: getTransactionsByHashes single hash on testnet', async () => {
  const { pool, getQueries } = fakePool();
  await getTransactionsByHashes(pool, 'testnet', [TX_HASH_A]);
  const queries = getQueries();
  assert.strictEqual(queries.length, 1);
  const q = queries[0]!;
  verifySqlSnapshot('getTransactionsByHashes_single_testnet', q.sql, q.params);

  // Same statement whatever the batch size or network: only the parameters change.
  assert.deepStrictEqual(q.params, [[TX_HASH_A], 'testnet']);
  assert.strictEqual(q.sql, TRANSACTIONS_BY_HASHES_SQL.replace(/\s+/g, ' ').trim());
  assert.ok(!q.sql.includes('testnet'), 'network must be a bound parameter');
});

test('getTransactionsByHashes with no hashes issues no query', async () => {
  let queries = 0;
  const pool = {
    query: async () => {
      queries += 1;
      return { rows: [] };
    },
  } as unknown as Pool;
  const result = await getTransactionsByHashes(pool, 'mainnet', []);
  assert.strictEqual(queries, 0);
  assert.strictEqual(result.size, 0);
});

// ─── Operations SQL Snapshots ────────────────────────────────────────────────

test('SQL snapshot: getOperations default query', async () => {
  const { pool, getLastQuery } = fakePool();
  await getOperations(pool, { network: 'mainnet', limit: 20 });
  const q = getLastQuery();
  verifySqlSnapshot('getOperations_default', q.sql, q.params);
});

test('SQL snapshot: getOperations filtered by account and type', async () => {
  const { pool, getLastQuery } = fakePool();
  await getOperations(pool, {
    network: 'mainnet',
    account: 'GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ',
    type: 'PAYMENT',
    limit: 20,
  });
  const q = getLastQuery();
  verifySqlSnapshot('getOperations_filtered', q.sql, q.params);
});

test('SQL snapshot: getOperationsByTransactionHash', async () => {
  const { pool, getLastQuery } = fakePool();
  const hash = 'tx-hash-not-interpolated-123';
  const network = 'testnet';
  await getOperationsByTransactionHash(pool, network, hash);
  const q = getLastQuery();

  assert.match(q.sql, /WHERE transaction_hash = \$1 AND network = \$2/);
  assert.doesNotMatch(q.sql, new RegExp(hash));
  assert.doesNotMatch(q.sql, new RegExp(network));
  assert.doesNotMatch(q.sql, /\bOFFSET\b/i);
  assert.deepEqual(q.params, [hash, network]);
  verifySqlSnapshot('getOperationsByTransactionHash_default', q.sql, q.params);
});

test('SQL snapshot: getOperations paginated forward', async () => {
  const { pool, getLastQuery } = fakePool();
  await getOperations(pool, {
    network: 'mainnet',
    cursor: encodeCursor('operations', [900, 'op123']),
    direction: 'FORWARD',
    limit: 20,
  });
  const q = getLastQuery();
  verifySqlSnapshot('getOperations_forward', q.sql, q.params);
});

test('SQL snapshot: getOperations paginated backward', async () => {
  const { pool, getLastQuery } = fakePool();
  await getOperations(pool, {
    network: 'mainnet',
    cursor: encodeCursor('operations', [900, 'op123']),
    direction: 'BACKWARD',
    limit: 20,
  });
  const q = getLastQuery();
  verifySqlSnapshot('getOperations_backward', q.sql, q.params);
});

// ─── Ledgers SQL Snapshots ───────────────────────────────────────────────────

test('SQL snapshot: getLedgers default query', async () => {
  const { pool, getLastQuery } = fakePool();
  await getLedgers(pool, 'mainnet', 20);
  const q = getLastQuery();
  verifySqlSnapshot('getLedgers_default', q.sql, q.params);
});

test('SQL snapshot: getLedgers paginated forward', async () => {
  const { pool, getLastQuery } = fakePool();
  const cursor = encodeCursor('ledgers', [500000]);
  await getLedgers(pool, 'mainnet', 20, cursor, 'FORWARD');
  const q = getLastQuery();
  verifySqlSnapshot('getLedgers_forward', q.sql, q.params);
});

test('SQL snapshot: getLedgers paginated backward', async () => {
  const { pool, getLastQuery } = fakePool();
  const cursor = encodeCursor('ledgers', [500000]);
  await getLedgers(pool, 'mainnet', 20, cursor, 'BACKWARD');
  const q = getLastQuery();
  verifySqlSnapshot('getLedgers_backward', q.sql, q.params);
});

test('SQL snapshot: getLedgerBySequence', async () => {
  const { pool, getLastQuery } = fakePool();
  await getLedgerBySequence(pool, 'mainnet', 500000);
  const q = getLastQuery();
  verifySqlSnapshot('getLedgerBySequence', q.sql, q.params);

  // Values are bound, never interpolated into the statement.
  assert.deepStrictEqual(q.params, [500000, 'mainnet']);
  assert.ok(!q.sql.includes('500000'), 'sequence must be a bound parameter');
  assert.ok(!q.sql.includes('mainnet'), 'network must be a bound parameter');
  // The network scopes the lookup, so the same sequence on another network never matches.
  assert.match(q.sql, /WHERE sequence = \$1 AND network = \$2/);
  // A point lookup: no pagination at all.
  assert.doesNotMatch(q.sql, /\bOFFSET\b/i);
});

// ─── Accounts SQL Snapshots ──────────────────────────────────────────────────

test('SQL snapshot: getAccounts recent activity default', async () => {
  const { pool, getLastQuery } = fakePool();
  await getAccounts(pool, { network: 'mainnet', limit: 20, orderBy: 'RECENT_ACTIVITY' });
  const q = getLastQuery();
  verifySqlSnapshot('getAccounts_recentActivity_default', q.sql, q.params);
});

test('SQL snapshot: getAccounts recent activity forward', async () => {
  const { pool, getLastQuery } = fakePool();
  const cursor = encodeCursor('accounts', [500000, 'GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ']);
  await getAccounts(pool, {
    network: 'mainnet',
    limit: 20,
    orderBy: 'RECENT_ACTIVITY',
    cursor,
    direction: 'FORWARD',
  });
  const q = getLastQuery();
  verifySqlSnapshot('getAccounts_recentActivity_forward', q.sql, q.params);
});

test('SQL snapshot: getAccounts recent activity backward', async () => {
  const { pool, getLastQuery } = fakePool();
  const cursor = encodeCursor('accounts', [500000, 'GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ']);
  await getAccounts(pool, {
    network: 'mainnet',
    limit: 20,
    orderBy: 'RECENT_ACTIVITY',
    cursor,
    direction: 'BACKWARD',
  });
  const q = getLastQuery();
  verifySqlSnapshot('getAccounts_recentActivity_backward', q.sql, q.params);
});

test('SQL snapshot: getAccounts address order default', async () => {
  const { pool, getLastQuery } = fakePool();
  await getAccounts(pool, { network: 'mainnet', limit: 20, orderBy: 'ADDRESS' });
  const q = getLastQuery();
  verifySqlSnapshot('getAccounts_address_default', q.sql, q.params);
});

test('SQL snapshot: getAccountsFromDb batch lookup', async () => {
  const { pool, getLastQuery } = fakePool();
  const addresses = [
    'GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ',
    'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
  ];
  await getAccountsFromDb(pool, 'mainnet', addresses);
  const q = getLastQuery();
  verifySqlSnapshot('getAccountsFromDb', q.sql, q.params);

  // The whole batch is one array parameter, never interpolated into the statement.
  assert.deepStrictEqual(q.params, [addresses, 'mainnet']);
  for (const address of addresses) {
    assert.ok(!q.sql.includes(address), 'addresses must be a bound parameter');
  }
  assert.ok(!q.sql.includes('mainnet'), 'network must be a bound parameter');
  // The network scopes the lookup, so an address indexed on another network never matches.
  assert.match(q.sql, /WHERE address = ANY\(\$1::text\[\]\) AND network = \$2/);
  // A batch lookup by key: no pagination at all.
  assert.doesNotMatch(q.sql, /\bOFFSET\b/i);
});

test('getAccountsFromDb with no addresses issues no query', async () => {
  let queries = 0;
  const pool = {
    query: async () => {
      queries += 1;
      return { rows: [] };
    },
  } as unknown as Pool;
  const result = await getAccountsFromDb(pool, 'mainnet', []);
  assert.strictEqual(queries, 0);
  assert.strictEqual(result.size, 0);
});

// ─── Events By Contract SQL Snapshots ────────────────────────────────────────

test('SQL snapshot: getEventsByContract default query', async () => {
  const { pool, getLastQuery } = fakePool();
  await getEventsByContract(pool, {
    network: 'mainnet',
    contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    limit: 20,
  });
  const q = getLastQuery();
  verifySqlSnapshot('getEventsByContract_default', q.sql, q.params);
});

test('SQL snapshot: getEventsByContract filtered with topic and cursor', async () => {
  const { pool, getLastQuery } = fakePool();
  await getEventsByContract(pool, {
    network: 'mainnet',
    contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    topic: 'transfer',
    cursor: encodeCursor('events', [900, 'evt-123']),
    direction: 'FORWARD',
    limit: 20,
  });
  const q = getLastQuery();
  verifySqlSnapshot('getEventsByContract_filtered_forward', q.sql, q.params);
});

// ─── Contract Storage Entries SQL Snapshots ──────────────────────────────────

test('SQL snapshot: getContractStorageEntries default query', async () => {
  const { pool, getLastQuery } = fakePool();
  await getContractStorageEntries(pool, {
    network: 'mainnet',
    contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    limit: 20,
  });
  const q = getLastQuery();
  verifySqlSnapshot('getContractStorageEntries_default', q.sql, q.params);
});

test('SQL snapshot: getContractStorageEntries filtered by durability and prefix', async () => {
  const { pool, getLastQuery } = fakePool();
  await getContractStorageEntries(pool, {
    network: 'mainnet',
    contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    durability: 'PERSISTENT',
    keyPrefix: 'user_balance_',
    cursor: 'key123',
    direction: 'FORWARD',
    limit: 20,
  });
  const q = getLastQuery();
  verifySqlSnapshot('getContractStorageEntries_filtered_forward', q.sql, q.params);
});

// ─── Operations By Asset SQL Snapshots ───────────────────────────────────────

test('SQL snapshot: getOperationsByAsset native XLM', async () => {
  const { pool, getLastQuery } = fakePool();
  await getOperationsByAsset(pool, {
    network: 'mainnet',
    asset: 'XLM',
    limit: 20,
  });
  const q = getLastQuery();
  verifySqlSnapshot('getOperationsByAsset_native_XLM', q.sql, q.params);
});

test('SQL snapshot: getOperationsByAsset issued token forward', async () => {
  const { pool, getLastQuery } = fakePool();
  await getOperationsByAsset(pool, {
    network: 'mainnet',
    asset: 'USDC:GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ',
    cursor: encodeCursor('operations', [900, 'op123']),
    direction: 'FORWARD',
    limit: 20,
  });
  const q = getLastQuery();
  verifySqlSnapshot('getOperationsByAsset_issued_forward', q.sql, q.params);
});

// ─── Search Transactions SQL Snapshots ───────────────────────────────────────

test('SQL snapshot: searchTransactions default query', async () => {
  const { pool, getLastQuery } = fakePool();
  await searchTransactions(pool, {
    network: 'mainnet',
    query: 'stellar payment',
    limit: 20,
  });
  const q = getLastQuery();
  verifySqlSnapshot('searchTransactions_default', q.sql, q.params);
});

test('SQL snapshot: searchTransactions paginated backward', async () => {
  const { pool, getLastQuery } = fakePool();
  const cursor = encodeCursor('search', [0.85, 500000, 'hash123']);
  await searchTransactions(pool, {
    network: 'mainnet',
    query: 'stellar payment',
    cursor,
    direction: 'BACKWARD',
    limit: 20,
  });
  const q = getLastQuery();
  verifySqlSnapshot('searchTransactions_backward', q.sql, q.params);
});

// ─── Top Accounts SQL Snapshots (#376) ───────────────────────────────────────

test('SQL snapshot: getTopAccountsByActivity windowed', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTopAccountsByActivity(pool, {
    network: 'mainnet',
    window: '7d',
    limit: 20,
  });
  const q = getLastQuery();
  assert.doesNotMatch(q.sql, /history_operations|history_trades/);
  assert.deepEqual(q.params, ['mainnet', 604800, 20]);
  verifySqlSnapshot('getTopAccountsByActivity_windowed', q.sql, q.params);
});

test('SQL snapshot: getTopAccountsByActivity all time', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTopAccountsByActivity(pool, {
    network: 'testnet',
    window: 'all',
    limit: 10,
  });
  const q = getLastQuery();
  assert.doesNotMatch(q.sql, /history_operations|history_trades/);
  assert.deepEqual(q.params, ['testnet', 10]);
  verifySqlSnapshot('getTopAccountsByActivity_all', q.sql, q.params);
});

// ─── Account Operations In Ledger SQL Snapshots (#451) ───────────────────────

test('SQL snapshot: getAccountOperationsInLedger default query', async () => {
  const { pool, getLastQuery } = fakePool();
  const address = 'GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ';
  await getAccountOperationsInLedger(pool, 'mainnet', 500000, address);
  const q = getLastQuery();
  assert.deepEqual(q.params, [500000, address, 'mainnet']);
  assert.doesNotMatch(q.sql, /mainnet|500000|GBRPYHIL/);
  assert.match(q.sql, /\bnetwork\s*=\s*\$\d+/);
  verifySqlSnapshot('getAccountOperationsInLedger_default', q.sql, q.params);
});

// ─── Transactions By Ledger SQL Snapshots (#450) ─────────────────────────────

test('SQL snapshot: getTransactionsByLedger default query', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTransactionsByLedger(pool, 'mainnet', 500000);
  const q = getLastQuery();
  assert.deepEqual(q.params, [500000, 'mainnet']);
  assert.doesNotMatch(q.sql, /mainnet|500000/);
  assert.match(q.sql, /\bnetwork\s*=\s*\$\d+/);
  verifySqlSnapshot('getTransactionsByLedger_default', q.sql, q.params);
});

// ─── Trades SQL Snapshots (#452) ─────────────────────────────────────────────

test('SQL snapshot: getTradesFromDb default query', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTradesFromDb(pool, 'mainnet', { limit: 20 });
  const q = getLastQuery();
  assert.deepEqual(q.params, ['mainnet', 20]);
  assert.doesNotMatch(q.sql, /mainnet/);
  assert.match(q.sql, /\bnetwork\s*=\s*\$\d+/);
  assert.doesNotMatch(q.sql, /\bOFFSET\b/i);
  verifySqlSnapshot('getTradesFromDb_default', q.sql, q.params);
});

test('SQL snapshot: getTradesFromDb filtered and paginated forward', async () => {
  const { pool, getLastQuery } = fakePool();
  const account = 'GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ';
  const issuer = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
  await getTradesFromDb(pool, 'mainnet', {
    account,
    baseAsset: { assetType: 'native' },
    counterAsset: {
      assetType: 'credit_alphanum4',
      assetCode: 'USDC',
      assetIssuer: issuer,
    },
    cursor: encodeCursor('trades', ['2026-01-01T00:00:00Z', 'trade-123']),
    limit: 20,
  });
  const q = getLastQuery();
  assert.deepEqual(q.params, [
    'mainnet',
    account,
    'native',
    'credit_alphanum4',
    'USDC',
    issuer,
    '2026-01-01T00:00:00Z',
    'trade-123',
    20,
  ]);
  assert.doesNotMatch(q.sql, /mainnet|GBRPYHIL|USDC|GA5ZSEJY|trade-123|2026-01-01/);
  assert.match(q.sql, /\bnetwork\s*=\s*\$\d+/);
  assert.match(q.sql, /\(ledger_close_time,\s*id\)\s*<\s*\(\$\d+::timestamptz,\s*\$\d+::text\)/);
  assert.doesNotMatch(q.sql, /\bOFFSET\b/i);
  verifySqlSnapshot('getTradesFromDb_filtered_forward', q.sql, q.params);
});

// ─── Table Count Estimate Or Exact SQL Snapshots (#453) ──────────────────────

test('SQL snapshot: getTableCountEstimateOrExact ledgers exact count', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTableCountEstimateOrExact(pool, 'ledgers', 'mainnet');
  const q = getLastQuery();
  assert.deepEqual(q.params, ['mainnet']);
  assert.doesNotMatch(q.sql, /mainnet/);
  assert.match(q.sql, /\bnetwork\s*=\s*\$\d+/);
  verifySqlSnapshot('getTableCountEstimateOrExact_ledgers', q.sql, q.params);
});

test('SQL snapshot: getTableCountEstimateOrExact exact fallback', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTableCountEstimateOrExact(pool, 'transactions', 'mainnet');
  const q = getLastQuery();
  assert.deepEqual(q.params, ['mainnet']);
  assert.doesNotMatch(q.sql, /mainnet/);
  assert.match(q.sql, /\bnetwork\s*=\s*\$\d+/);
  verifySqlSnapshot('getTableCountEstimateOrExact_exactFallback', q.sql, q.params);
});

test('SQL snapshot: getTableCountEstimateOrExact pg_class estimate', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTableCountEstimateOrExact(pool, 'transactions', 'mainnet', {
    affordableThreshold: 0,
  });
  const q = getLastQuery();
  assert.deepEqual(q.params, ['transactions']);
  assert.doesNotMatch(q.sql, /transactions/);
  verifySqlSnapshot('getTableCountEstimateOrExact_estimate', q.sql, q.params);
});

test('SQL snapshot: getTableCountEstimateOrExact filtered whereClause', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTableCountEstimateOrExact(pool, 'transactions', 'mainnet', {
    whereClause: 'network = $1 AND successful = $2',
    params: ['mainnet', true],
  });
  const q = getLastQuery();
  assert.deepEqual(q.params, ['mainnet', true]);
  assert.doesNotMatch(q.sql, /mainnet|true/);
  assert.match(q.sql, /\bnetwork\s*=\s*\$\d+/);
  verifySqlSnapshot('getTableCountEstimateOrExact_filtered', q.sql, q.params);
});

// ─── Latest Ledger SQL Snapshots (#626) ──────────────────────────────────────

test('SQL snapshot: getLatestLedgerFromDb default query', async () => {
  const { pool, getLastQuery } = fakePool();
  await getLatestLedgerFromDb(pool, 'mainnet');
  const q = getLastQuery();
  assert.deepEqual(q.params, ['mainnet']);
  assert.doesNotMatch(q.sql, /mainnet/);
  assert.match(q.sql, /\bnetwork\s*=\s*\$1/);
  assert.match(q.sql, /ORDER BY sequence DESC LIMIT 1/);
  verifySqlSnapshot('getLatestLedgerFromDb_default', q.sql, q.params);
});

// ─── Price History SQL Snapshots (#630) ──────────────────────────────────────

test('SQL snapshot: getPriceHistoryFromDb native XLM vs issued token', async () => {
  const { pool, getLastQuery } = fakePool();
  await getPriceHistoryFromDb(
    pool,
    'mainnet',
    'XLM',
    'USDC:GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ',
    new Date('2026-01-01T00:00:00Z'),
    new Date('2026-01-02T00:00:00Z'),
    3600
  );
  const q = getLastQuery();
  assert.match(q.sql, /\bnetwork\s*=\s*\$4/);
  assert.match(q.sql, /base_asset_type = \$5/);
  assert.match(q.sql, /counter_asset_type = \$8/);
  assert.doesNotMatch(q.sql, /mainnet|GBRPYHIL/);
  verifySqlSnapshot('getPriceHistoryFromDb_nativeXLM', q.sql, q.params);
});

test('SQL snapshot: getPriceHistoryFromDb two issued tokens', async () => {
  const { pool, getLastQuery } = fakePool();
  await getPriceHistoryFromDb(
    pool,
    'testnet',
    'USDC:GBRPYHIL2CI537KXVHBV4Z6G7MXNGSQXN4F2XGJFFHJ3KJV3J4WKZQLQ',
    'EURC:GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
    new Date('2026-01-01T00:00:00Z'),
    new Date('2026-01-02T00:00:00Z'),
    86400
  );
  const q = getLastQuery();
  verifySqlSnapshot('getPriceHistoryFromDb_twoIssuedTokens', q.sql, q.params);
});

// ─── Liquidity Pools SQL Snapshots (#631, #632) ──────────────────────────────

test('SQL snapshot: getLiquidityPoolsFromDb default query', async () => {
  const { pool, getLastQuery } = fakePool();
  await getLiquidityPoolsFromDb(pool, 'mainnet', 20, null);
  const q = getLastQuery();
  assert.deepEqual(q.params, ['mainnet', 20]);
  assert.doesNotMatch(q.sql, /mainnet/);
  assert.match(q.sql, /\bnetwork\s*=\s*\$1/);
  assert.match(q.sql, /ORDER BY reserve_a DESC, reserve_b DESC, pool_id/);
  assert.match(q.sql, /LIMIT \$2/);
  assert.doesNotMatch(q.sql, /\bOFFSET\b/i);
  verifySqlSnapshot('getLiquidityPoolsFromDb_default', q.sql, q.params);
});

test('SQL snapshot: getLiquidityPoolsFromDb with cursor', async () => {
  const { pool, getLastQuery } = fakePool();
  const cursor = encodeCursor('liquidityPools', ['123.45', 'pool-123']);
  await getLiquidityPoolsFromDb(pool, 'mainnet', 20, cursor);
  const q = getLastQuery();
  verifySqlSnapshot('getLiquidityPoolsFromDb_cursor', q.sql, q.params);
});

test('SQL snapshot: getLiquidityPoolFromDb default query', async () => {
  const { pool, getLastQuery } = fakePool();
  await getLiquidityPoolFromDb(pool, 'mainnet', 'pool-123');
  const q = getLastQuery();
  assert.deepEqual(q.params, ['mainnet', 'pool-123']);
  assert.doesNotMatch(q.sql, /mainnet|pool-123/);
  assert.match(q.sql, /\bnetwork\s*=\s*\$1 AND pool_id = \$2/);
  assert.doesNotMatch(q.sql, /\bOFFSET\b/i);
  verifySqlSnapshot('getLiquidityPoolFromDb_default', q.sql, q.params);
});

// ─── Token Transfers SQL Snapshots (#590) ────────────────────────────────────
// tokenTransfers reads the indexed SEP-41 movements. Values are bound, the
// network is always in the predicate, and keyset pagination uses
// (ledger, event_id) rather than OFFSET.

const TT_CONTRACT = 'CAAZ6XOMTW4P3ELVQYYXEBJ5Q2YZ5ECNQ4JQKX4XQ7D4VQ2YQ6XQABC';
const TT_ACCOUNT = 'GALICETOKENACCOUNT';

test('SQL snapshot: getTokenTransfers default listing', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTokenTransfers(pool, { network: 'mainnet', limit: 20 });
  const q = getLastQuery();
  assert.deepEqual(q.params, ['mainnet', 20]);
  assert.doesNotMatch(q.sql, /mainnet/);
  assert.match(q.sql, /\bnetwork\s*=\s*\$1/);
  assert.match(q.sql, /ORDER BY ledger DESC, event_id DESC/);
  assert.match(q.sql, /LIMIT \$2/);
  assert.doesNotMatch(q.sql, /\bOFFSET\b/i);
  verifySqlSnapshot('getTokenTransfers_default', q.sql, q.params);
});

test('SQL snapshot: getTokenTransfers by contract', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTokenTransfers(pool, { network: 'mainnet', contractId: TT_CONTRACT, limit: 20 });
  const q = getLastQuery();
  assert.deepEqual(q.params, ['mainnet', TT_CONTRACT, 20]);
  assert.doesNotMatch(q.sql, /mainnet|CAAZ6/);
  assert.match(q.sql, /\bcontract_id\s*=\s*\$2/);
  assert.doesNotMatch(q.sql, /\bOFFSET\b/i);
  verifySqlSnapshot('getTokenTransfers_byContract', q.sql, q.params);
});

test('SQL snapshot: getTokenTransfers by account', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTokenTransfers(pool, { network: 'mainnet', account: TT_ACCOUNT, limit: 20 });
  const q = getLastQuery();
  assert.deepEqual(q.params, ['mainnet', TT_ACCOUNT, 20]);
  assert.doesNotMatch(q.sql, /mainnet|GALICE/);
  assert.match(q.sql, /\(from_address = \$2 OR to_address = \$2\)/);
  assert.doesNotMatch(q.sql, /\bOFFSET\b/i);
  verifySqlSnapshot('getTokenTransfers_byAccount', q.sql, q.params);
});

test('SQL snapshot: getTokenTransfers filters and keyset cursor', async () => {
  const { pool, getLastQuery } = fakePool();
  await getTokenTransfers(pool, {
    network: 'testnet',
    contractId: TT_CONTRACT,
    account: TT_ACCOUNT,
    eventType: 'TRANSFER',
    fromLedger: 100,
    toLedger: 200,
    cursor: encodeCursor('tokenTransfers', [150, '0000000150-0000000001']),
    limit: 10,
  });
  const q = getLastQuery();
  assert.deepEqual(q.params, [
    'testnet',
    TT_CONTRACT,
    TT_ACCOUNT,
    'transfer',
    100,
    200,
    150,
    '0000000150-0000000001',
    10,
  ]);
  assert.doesNotMatch(q.sql, /testnet|CAAZ6|GALICE|'transfer'|0000000150/);
  assert.match(q.sql, /\(ledger, event_id\) < \(\$7::bigint, \$8::text\)/);
  assert.doesNotMatch(q.sql, /\bOFFSET\b/i);
  verifySqlSnapshot('getTokenTransfers_filters_cursor', q.sql, q.params);
});
