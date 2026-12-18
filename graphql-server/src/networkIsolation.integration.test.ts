/**
 * Network isolation, against a real Postgres.
 *
 * The unit tests assert that a `network = $n` predicate is *present* in the SQL
 * a function builds. That is not the same claim as "a mainnet row never appears
 * under a testnet query", which is the one that matters: when the filter is
 * missing or scoped wrongly the results do not look broken, they look plausible.
 * A ledger sequence, transaction hash, operation id and account address all
 * exist on every chain, so a page that quietly returns mainnet rows under a
 * testnet label is indistinguishable from a correct one to the client reading
 * it.
 *
 * So the seed here is built to make the mix-up detectable rather than to make
 * the happy path tidy: both networks carry the *same* ledger sequences, the
 * same transaction hash, the same operation ids, the same account address, the
 * same contract id and the same custom-event id, and the values differ per
 * network. A query that returns the other network's row is then wrong in a way
 * the assertion can see — it is the wrong memo, the wrong balance, the wrong
 * marker — rather than merely present.
 *
 * A second group of tests covers keyset paging, where the cursor is resolved by
 * a subquery rather than a predicate. That subquery is a filter like any other
 * and can be the one that forgets the network: a page-2 request whose cursor
 * resolves against another chain's row either repeats a row or returns nothing.
 *
 * The subscription path is included because it filters differently from every
 * query: a notification is dropped unless it carries the subscribed network,
 * *and* the rows it then triggers are read scoped to that network. Both halves
 * are asserted, and so is the legacy case of a notification with no network
 * field, where the subscribed network is the only thing that can scope the read.
 *
 * Skipped unless `TEST_DATABASE_URL` is set; CI provides one.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { resolvers, createContext, type Context } from './resolvers';
import { createSubscriptionResolvers, type SubscriptionContext } from './subscriptions';
import { resolveNetworks, type NetworkRegistry } from './networks';
import type { IndexedNotification } from './notifications';
import type { LedgerNotifier } from './pubsub';

const DATABASE_URL = process.env['TEST_DATABASE_URL'];
const skip = DATABASE_URL ? false : 'TEST_DATABASE_URL is not set';

const TEST_TIMEOUT_MS = 30_000;

/**
 * Both networks declare a ledger at 990_010 — the same sequence on two chains,
 * which is the ordinary case and the reason a single-column key would drop one
 * network's rows the moment the other wrote the same number.
 */
const SHARED_LEDGER = 990_010;
/** Mainnet indexes further ahead than testnet, so a leaked MAX() is visible. */
const MAINNET_TIP = 990_050;
const TESTNET_TIP = 990_020;

const ACCOUNT = 'GISOLATION';
const COUNTERPARTY = 'GCOUNTERPARTY';
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const ASSET = `USDC:${ISSUER}`;
const CONTRACT = 'CISOISOLATION';
const STORAGE_KEY = 'kIsolationKey';
const SPONSOR = 'GSPONSOR_ISOLATION';
const SIGNER_KEY = 'GSIGNER_ISOLATION';
const ROLLUP_BUCKET = '2026-01-01T12:00:00Z';

const TX_HASH = 'tx_isolation_shared';
const TX_TAIL = 'tx_isolation_tail';
const OP_HEAD = 'op_isolation_head';
const OP_TAIL = 'op_isolation';
const EVENT_ID = 'evt_isolation_shared';
const CUSTOM_EVENT_ID = 'cev_isolation_shared';

const MAINNET = 'MAINNET';
const TESTNET = 'TESTNET';

let pool: Pool;
let registry: NetworkRegistry;

/**
 * A Horizon URL that refuses the connection immediately.
 *
 * The freshness and account resolvers fall back to Horizon for rows the
 * database does not have; the seed covers every row they would ask for, so this
 * only bounds the cost of a mistake from three retries to one refusal.
 */
const NO_HORIZON = 'http://127.0.0.1:1';

function context(): Context {
  return createContext(pool, { registry });
}

async function clear(): Promise<void> {
  for (const network of ['mainnet', 'testnet']) {
    await pool.query(
      `DELETE FROM operations
        WHERE ledger IN ($1, $2, $3) AND network = $4`,
      [SHARED_LEDGER, MAINNET_TIP, TESTNET_TIP, network]
    );
    await pool.query(
      `DELETE FROM transactions
        WHERE ledger IN ($1, $2, $3) AND network = $4`,
      [SHARED_LEDGER, MAINNET_TIP, TESTNET_TIP, network]
    );
    await pool.query(
      `DELETE FROM accounts WHERE address = $1 AND network = $2`,
      [ACCOUNT, network]
    );
    await pool.query(
      `DELETE FROM ledgers WHERE sequence IN ($1, $2, $3) AND network = $4`,
      [SHARED_LEDGER, MAINNET_TIP, TESTNET_TIP, network]
    );
    await pool.query(
      `DELETE FROM custom_events WHERE event_id = $1 AND network = $2`,
      [CUSTOM_EVENT_ID, network]
    );
    await pool.query(
      `DELETE FROM contract_schemas WHERE contract_id = $1 AND network = $2`,
      [CONTRACT, network]
    );
    await pool.query(
      `DELETE FROM contract_storage_entries WHERE contract_id = $1 AND key = $2 AND network = $3`,
      [CONTRACT, STORAGE_KEY, network]
    );
    await pool.query(
      `DELETE FROM contract_events WHERE contract_id = $1 AND id = $2 AND network = $3`,
      [CONTRACT, EVENT_ID, network]
    );
    await pool.query(
      `DELETE FROM account_signers WHERE account_address = $1 AND key = $2 AND network = $3`,
      [ACCOUNT, SIGNER_KEY, network]
    );
    await pool.query(
      `DELETE FROM sponsorships WHERE sponsor = $1 AND sponsored_id = $2 AND network = $3`,
      [SPONSOR, ACCOUNT, network]
    );
    await pool.query(
      `DELETE FROM contract_deployments WHERE contract_id = $1 AND network = $2`,
      [CONTRACT, network]
    );
    await pool.query(
      `DELETE FROM activity_rollups WHERE bucket_start = $1 AND granularity = 'hour' AND network = $2`,
      [ROLLUP_BUCKET, network]
    );
  }
}

/**
 * One network's share of the seed.
 *
 * `OP_HEAD` is the row that carries the cross-network paging risk. It exists on
 * both networks under the same id, and it sits at each network's *own* tip
 * (mainnet 990_050, testnet 990_020) rather than at a shared one. Keyset paging
 * resolves the cursor by a subquery rather than a predicate, so a subquery that
 * omits the network compares the second page against the other chain's row —
 * and because mainnet's boundary sits *later*, testnet's own row falls inside
 * it and is returned a second time. An identical sequence on both networks
 * would hide the bug behind a coincidentally correct answer.
 */
interface Seed {
  network: string;
  /** Ledger holding the shared ledger/transaction/operation/event rows. */
  sharedLedger: number;
  /** Ledger holding the rows that make each network's tip differ. */
  tipLedger: number;
  /** Account sequence, unique per network. */
  accountSequence: string;
  /** USDC holding, unique per network. */
  usdcBalance: string;
  /** Memo marker, unique per network. */
  memo: string;
  /** USDC payment amount. */
  usdcAmount: string;
  /** Native payment amount. */
  nativeAmount: string;
  /** Value of the custom event's marker field. */
  marker: string;
  /** Value of the contract storage entry. */
  storageValue: string;
  /** Which custom event the contract's schema declares on this network. */
  eventName: string;
  /** Signer weight on this network. */
  signerWeight: number;
  /** Contract wasm hash on this network. */
  wasmHash: string;
  /** Rollup transaction count on this network. */
  rollupTxCount: number;
}

const MAINNET_SEED: Seed = {
  network: 'mainnet',
  sharedLedger: SHARED_LEDGER,
  tipLedger: MAINNET_TIP,
  accountSequence: '11',
  usdcBalance: '100',
  memo: 'ISOLATION-MAINNET-ORDER-4471',
  usdcAmount: '25',
  nativeAmount: '10',
  marker: 'mainnet',
  storageValue: 'mainnet-value',
  eventName: 'transfer',
  signerWeight: 1,
  wasmHash: 'wasm_isolation_mainnet',
  rollupTxCount: 111,
};

const TESTNET_SEED: Seed = {
  network: 'testnet',
  sharedLedger: SHARED_LEDGER,
  tipLedger: TESTNET_TIP,
  accountSequence: '22',
  usdcBalance: '400',
  memo: 'ISOLATION-TESTNET-ORDER-4471',
  usdcAmount: '75',
  nativeAmount: '70',
  marker: 'testnet',
  storageValue: 'testnet-value',
  eventName: 'swap',
  signerWeight: 2,
  wasmHash: 'wasm_isolation_testnet',
  rollupTxCount: 222,
};

async function seedNetwork(seed: Seed): Promise<void> {
  const n = seed.network;

  for (const sequence of [seed.sharedLedger, seed.tipLedger]) {
    await pool.query(
      `INSERT INTO ledgers (sequence, closed_at, transaction_count, operation_count, network)
       VALUES ($1, NOW(), 1, 1, $2)
       ON CONFLICT (sequence, network) DO NOTHING`,
      [sequence, n]
    );
  }

  // The same hash exists on both networks; only the memo tells them apart.
  await pool.query(
    `INSERT INTO transactions (hash, ledger, created_at, source_account, fee_charged, operation_count, successful, memo_type, memo, network)
     VALUES ($1, $2, '2026-01-01T12:00:00Z', $3, 100, 1, true, 'text', $4, $5)
     ON CONFLICT (hash, network) DO UPDATE SET memo = EXCLUDED.memo`,
    [TX_HASH, seed.sharedLedger, ACCOUNT, seed.memo, n]
  );

  await pool.query(
    `INSERT INTO transactions (hash, ledger, created_at, source_account, fee_charged, operation_count, successful, memo_type, memo, network)
     VALUES ($1, $2, '2026-01-01T13:00:00Z', $3, 100, 1, true, 'text', $4, $5)
     ON CONFLICT (hash, network) DO UPDATE SET memo = EXCLUDED.memo`,
    [TX_TAIL, seed.tipLedger, ACCOUNT, `${seed.memo}-TAIL`, n]
  );

  // The same address on both networks, holding different balances.
  await pool.query(
    `INSERT INTO accounts (address, sequence, subentry_count, last_modified_ledger, num_sponsored, num_sponsoring, balances, flags, thresholds, network)
     VALUES ($1, $2, 0, $3, 0, 0, $4, '{}', '{}', $5)
     ON CONFLICT (address, network) DO UPDATE
       SET sequence = EXCLUDED.sequence, balances = EXCLUDED.balances`,
    [
      ACCOUNT,
      seed.accountSequence,
      seed.tipLedger,
      JSON.stringify([
        { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER, balance: seed.usdcBalance },
      ]),
      n,
    ]
  );

  // USDC payment at the network's tip ledger, so supply and volume differ too.
  await pool.query(
    `INSERT INTO operations (id, type, transaction_hash, ledger, created_at, source_account, details, network)
     VALUES ($1, 'payment', $2, $3, '2026-01-01T13:00:00Z', $4, $5, $6)
     ON CONFLICT (id, network) DO UPDATE SET details = EXCLUDED.details`,
    [
      OP_HEAD,
      TX_TAIL,
      seed.tipLedger,
      ACCOUNT,
      JSON.stringify({
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: ISSUER,
        amount: seed.usdcAmount,
        from: COUNTERPARTY,
        to: ACCOUNT,
      }),
      n,
    ]
  );

  // Native payment into the same account, which is what balance history reads.
  await pool.query(
    `INSERT INTO operations (id, type, transaction_hash, ledger, created_at, source_account, details, network)
     VALUES ($1, 'payment', $2, $3, '2026-01-01T12:00:00Z', $4, $5, $6)
     ON CONFLICT (id, network) DO UPDATE SET details = EXCLUDED.details`,
    [
      OP_TAIL,
      TX_HASH,
      seed.sharedLedger,
      COUNTERPARTY,
      JSON.stringify({ asset_type: 'native', amount: seed.nativeAmount, from: COUNTERPARTY, to: ACCOUNT }),
      n,
    ]
  );

  await pool.query(
    `INSERT INTO contract_events (id, type, contract_id, ledger, created_at, paging_token, topics, value, network)
     VALUES ($1, 'contract', $2, $3, '2026-01-01T12:00:00Z', $4, ARRAY['"transfer"']::text[], $5, $6)
     ON CONFLICT (id, network) DO UPDATE SET value = EXCLUDED.value`,
    [
      EVENT_ID,
      CONTRACT,
      seed.sharedLedger,
      `${seed.network}-paging-token`,
      JSON.stringify({ marker: seed.marker }),
      n,
    ]
  );

  // The same contract id, but each network registers a different schema: the
  // same contract address decoding differently per chain is the case a
  // per-network lookup exists for, and a shared lookup would serve the wrong
  // one's field types.
  const definition =
    seed.eventName === 'transfer'
      ? {
          contractId: CONTRACT,
          version: 1,
          events: [
            {
              name: 'transfer',
              topic: 'transfer',
              fields: [{ name: 'amount', type: 'i128', source: 'value.amount' }],
            },
          ],
        }
      : {
          contractId: CONTRACT,
          version: 2,
          events: [
            {
              name: 'swap',
              topic: 'swap',
              fields: [{ name: 'marker', type: 'string', source: 'value.marker' }],
            },
          ],
        };

  await pool.query(
    `INSERT INTO contract_schemas (contract_id, version, definition, network)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (contract_id, network) DO UPDATE
       SET version = EXCLUDED.version, definition = EXCLUDED.definition`,
    [CONTRACT, definition.version, JSON.stringify(definition), n]
  );

  await pool.query(
    `INSERT INTO custom_events (event_id, contract_id, event_name, ledger, created_at, schema_version, fields, network)
     VALUES ($1, $2, $3, $4, '2026-01-01T12:00:00Z', $5, $6, $7)
     ON CONFLICT (event_id, event_name, network) DO UPDATE SET fields = EXCLUDED.fields`,
    [
      CUSTOM_EVENT_ID,
      CONTRACT,
      seed.eventName,
      seed.sharedLedger,
      definition.version,
      JSON.stringify({ amount: seed.nativeAmount, marker: seed.marker }),
      n,
    ]
  );

  // The same contract and the same key on both networks.
  await pool.query(
    `INSERT INTO contract_storage_entries (contract_id, key, durability, state, value, last_modified_ledger, network)
     VALUES ($1, $2, 'persistent', 'active', $3, $4, $5)
     ON CONFLICT (contract_id, key, network) DO UPDATE SET value = EXCLUDED.value`,
    [CONTRACT, STORAGE_KEY, JSON.stringify({ marker: seed.marker }), seed.sharedLedger, n]
  );

  // Extended query tables: signers, sponsorships, contract deployments, and rollups.
  await pool.query(
    `INSERT INTO account_signers (network, account_address, key, type, weight, last_modified_ledger)
     VALUES ($1, $2, $3, 'ed25519_public_key', $4, $5)
     ON CONFLICT (network, account_address, key) DO UPDATE SET weight = EXCLUDED.weight`,
    [n, ACCOUNT, SIGNER_KEY, seed.signerWeight, seed.sharedLedger]
  );

  await pool.query(
    `INSERT INTO sponsorships (sponsor, sponsored_id, sponsored_type, ledger, created_at, network)
     VALUES ($1, $2, 'account', $3, '2026-01-01T12:00:00Z', $4)
     ON CONFLICT (sponsored_id, network) DO UPDATE SET sponsor = EXCLUDED.sponsor`,
    [SPONSOR, ACCOUNT, seed.sharedLedger, n]
  );

  await pool.query(
    `INSERT INTO contract_deployments (network, contract_id, deployer, wasm_hash, deployed_ledger, deployed_at)
     VALUES ($1, $2, $3, $4, $5, '2026-01-01T12:00:00Z')
     ON CONFLICT (network, contract_id) DO UPDATE SET wasm_hash = EXCLUDED.wasm_hash, deployed_ledger = EXCLUDED.deployed_ledger`,
    [n, CONTRACT, ACCOUNT, seed.wasmHash, seed.tipLedger]
  );

  await pool.query(
    `INSERT INTO activity_rollups (network, granularity, bucket_start, transaction_count, operation_count, active_accounts, total_volume)
     VALUES ($1, 'hour', $2, $3, 10, 5, 1000)
     ON CONFLICT (network, granularity, bucket_start) DO UPDATE SET transaction_count = EXCLUDED.transaction_count`,
    [n, ROLLUP_BUCKET, seed.rollupTxCount]
  );
}

before(async () => {
  if (skip) return;
  pool = new Pool({ connectionString: DATABASE_URL });
  registry = resolveNetworks({
    NETWORKS: 'mainnet,testnet',
    MAINNET_HORIZON_URL: NO_HORIZON,
    TESTNET_HORIZON_URL: NO_HORIZON,
    PRIMARY_NETWORK: 'mainnet',
  });
  await clear();
  await seedNetwork(MAINNET_SEED);
  await seedNetwork(TESTNET_SEED);
});

after(async () => {
  if (skip) return;
  await clear();
  await pool.end();
});

// ── Rows sharing a key are kept distinct ──────────────────────────────────────

test('the same ledger sequence, hash, operation id and address coexist per network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const counts = await pool.query<{ network: string; ledgers: string; transactions: string; operations: string; accounts: string }>(
    `SELECT l.network,
            (SELECT COUNT(*) FROM ledgers      WHERE sequence = $1 AND network = l.network) AS ledgers,
            (SELECT COUNT(*) FROM transactions WHERE hash     = $2 AND network = l.network) AS transactions,
            (SELECT COUNT(*) FROM operations   WHERE id       = $3 AND network = l.network) AS operations,
            (SELECT COUNT(*) FROM accounts     WHERE address  = $4 AND network = l.network) AS accounts
       FROM (VALUES ('mainnet'), ('testnet')) AS l(network)`,
    [SHARED_LEDGER, TX_HASH, OP_TAIL, ACCOUNT]
  );

  assert.equal(counts.rows.length, 2);
  for (const row of counts.rows) {
    assert.equal(row.ledgers, '1', `${row.network} should keep its own ledger row`);
    assert.equal(row.transactions, '1', `${row.network} should keep its own transaction row`);
    assert.equal(row.operations, '1', `${row.network} should keep its own operation row`);
    assert.equal(row.accounts, '1', `${row.network} should keep its own account row`);
  }
});

// ── Flat queries ──────────────────────────────────────────────────────────────

test('transactions returns only the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.transactions(undefined, { network: MAINNET, limit: 10 }, ctx);
  const testnet = await resolvers.Query.transactions(undefined, { network: TESTNET, limit: 10 }, ctx);

  assert.ok(mainnet.items.length > 0 && testnet.items.length > 0);
  for (const item of mainnet.items) {
    assert.equal(item.network, 'mainnet', 'a mainnet query returned a testnet row');
    assert.ok(!String(item.memo).includes('TESTNET'), `mainnet query leaked memo ${item.memo}`);
  }
  for (const item of testnet.items) {
    assert.equal(item.network, 'testnet', 'a testnet query returned a mainnet row');
    assert.ok(!String(item.memo).includes('MAINNET'), `testnet query leaked memo ${item.memo}`);
  }
  // Newest first, so each network leads with its own tip row.
  assert.equal(mainnet.items[0]?.memo, `${MAINNET_SEED.memo}-TAIL`);
  assert.equal(testnet.items[0]?.memo, `${TESTNET_SEED.memo}-TAIL`);
  // And the shared-sequence row is present on both, with that network's memo.
  assert.equal(mainnet.items.find(tx => tx.hash === TX_HASH)?.memo, MAINNET_SEED.memo);
  assert.equal(testnet.items.find(tx => tx.hash === TX_HASH)?.memo, TESTNET_SEED.memo);
});

test('omitting network serves the primary, and naming an unconfigured network is an error', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const defaulted = await resolvers.Query.transactions(undefined, { limit: 10 }, ctx);
  assert.equal(defaulted.items[0]?.network, 'mainnet');

  await assert.rejects(
    () => resolvers.Query.transactions(undefined, { network: 'FUTURENET', limit: 10 }, ctx),
    /not configured/i
  );
});

test('transaction by hash resolves within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.transaction(undefined, { network: MAINNET, hash: TX_HASH }, ctx);
  const testnet = await resolvers.Query.transaction(undefined, { network: TESTNET, hash: TX_HASH }, ctx);

  assert.equal(mainnet?.memo, MAINNET_SEED.memo);
  assert.equal(testnet?.memo, TESTNET_SEED.memo);
});

test('account by address resolves within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.account(undefined, { network: MAINNET, address: ACCOUNT }, ctx);
  const testnet = await resolvers.Query.account(undefined, { network: TESTNET, address: ACCOUNT }, ctx);

  assert.equal(mainnet?.sequence, MAINNET_SEED.accountSequence);
  assert.equal(testnet?.sequence, TESTNET_SEED.accountSequence);
  assert.equal(mainnet?.balances[0]?.balance, MAINNET_SEED.usdcBalance);
  assert.equal(testnet?.balances[0]?.balance, TESTNET_SEED.usdcBalance);
});

test('operations returns only the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  for (const [network, seed] of [[MAINNET, MAINNET_SEED], [TESTNET, TESTNET_SEED]] as const) {
    const result = await resolvers.Query.operations(undefined, { network, limit: 20 }, ctx);
    assert.ok(result.items.length > 0, `${network} should return its own operations`);
    for (const item of result.items) {
      assert.equal(item.network, seed.network);
    }
  }
});

test('operations filtered by account stay inside the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  for (const [network, seed] of [[MAINNET, MAINNET_SEED], [TESTNET, TESTNET_SEED]] as const) {
    const result = await resolvers.Query.operations(undefined, { network, account: ACCOUNT, limit: 20 }, ctx);
    assert.deepEqual(result.items.map(op => op.id), [OP_HEAD]);
    assert.equal(result.items[0]?.amount, seed.usdcAmount);
  }
});

test('operations filtered by asset stay inside the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  for (const [network, seed] of [[MAINNET, MAINNET_SEED], [TESTNET, TESTNET_SEED]] as const) {
    const result = await resolvers.Query.operations(undefined, { network, asset: ASSET, limit: 20 }, ctx);
    assert.deepEqual(result.items.map(op => op.id), [OP_HEAD]);
    assert.equal(result.items[0]?.amount, seed.usdcAmount);
  }
});

test('search returns only the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.search(undefined, { network: MAINNET, query: 'ORDER-4471', limit: 10 }, ctx);
  const testnet = await resolvers.Query.search(undefined, { network: TESTNET, query: 'ORDER-4471', limit: 10 }, ctx);

  assert.ok(mainnet.items.some(tx => tx.hash === TX_HASH), 'mainnet memo should match');
  assert.ok(testnet.items.some(tx => tx.hash === TX_HASH), 'testnet memo should match');
  for (const item of mainnet.items) {
    assert.equal(item.network, 'mainnet');
    assert.ok(!String(item.memo).includes('TESTNET'));
  }
  for (const item of testnet.items) {
    assert.equal(item.network, 'testnet');
    assert.ok(!String(item.memo).includes('MAINNET'));
  }
});

test('events for a contract stay inside the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.events(undefined, { network: MAINNET, contractId: CONTRACT, limit: 10 }, ctx);
  const testnet = await resolvers.Query.events(undefined, { network: TESTNET, contractId: CONTRACT, limit: 10 }, ctx);

  assert.equal(mainnet.items.length, 1);
  assert.equal(testnet.items.length, 1);
  assert.match(String(mainnet.items[0]?.value), new RegExp(MAINNET_SEED.marker));
  assert.match(String(testnet.items[0]?.value), new RegExp(TESTNET_SEED.marker));
});

test('contract storage entries stay inside the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.contractStorageEntries(undefined, { network: MAINNET, contractId: CONTRACT, limit: 10 }, ctx);
  const testnet = await resolvers.Query.contractStorageEntries(undefined, { network: TESTNET, contractId: CONTRACT, limit: 10 }, ctx);

  assert.equal(mainnet.items.length, 1);
  assert.equal(testnet.items.length, 1);
  assert.match(String(mainnet.items[0]?.value), new RegExp(MAINNET_SEED.marker));
  assert.match(String(testnet.items[0]?.value), new RegExp(TESTNET_SEED.marker));
});

test('latestLedger reports each network own tip', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.latestLedger(undefined, { network: MAINNET }, ctx);
  const testnet = await resolvers.Query.latestLedger(undefined, { network: TESTNET }, ctx);

  assert.equal(mainnet?.sequence, MAINNET_TIP);
  assert.equal(testnet?.sequence, TESTNET_TIP);
  assert.equal(mainnet?.network, 'mainnet');
  assert.equal(testnet?.network, 'testnet');
});

test('ledger by sequence resolves within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  // The same sequence number, present on both chains, must not resolve to
  // whichever row the primary network's index happens to find first.
  const mainnet = await resolvers.Query.ledger(undefined, { network: MAINNET, sequence: SHARED_LEDGER }, ctx);
  const testnet = await resolvers.Query.ledger(undefined, { network: TESTNET, sequence: SHARED_LEDGER }, ctx);

  assert.equal(mainnet?.network, 'mainnet');
  assert.equal(testnet?.network, 'testnet');
  assert.equal(mainnet?.sequence, SHARED_LEDGER);
  assert.equal(testnet?.sequence, SHARED_LEDGER);
});

test('asset detail counts only the requested network holders and volume', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();
  const args = { asset: ASSET, from: '2026-01-01T00:00:00Z', to: '2026-01-03T00:00:00Z', bucketSeconds: 86400 };

  const mainnet = await resolvers.Query.asset(undefined, { network: MAINNET, ...args }, ctx);
  const testnet = await resolvers.Query.asset(undefined, { network: TESTNET, ...args }, ctx);

  assert.equal(mainnet.supply, MAINNET_SEED.usdcBalance);
  assert.equal(testnet.supply, TESTNET_SEED.usdcBalance);
  const volume = (detail: { series: { volume: string }[] }) =>
    detail.series.reduce((sum, bucket) => sum + Number(bucket.volume), 0);
  assert.equal(volume(mainnet), Number(MAINNET_SEED.usdcAmount));
  assert.equal(volume(testnet), Number(TESTNET_SEED.usdcAmount));
});

test('balance history replays only the requested network operations', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();
  const args = {
    address: ACCOUNT,
    asset: 'XLM',
    from: '2026-01-01T00:00:00Z',
    to: '2026-01-02T00:00:00Z',
  };

  const mainnet = await resolvers.Query.accountBalanceHistory(undefined, { network: MAINNET, ...args }, ctx);
  const testnet = await resolvers.Query.accountBalanceHistory(undefined, { network: TESTNET, ...args }, ctx);

  const last = (history: { snapshots: { balance: string }[] }) =>
    history.snapshots.at(-1)?.balance ?? '0';
  assert.equal(last(mainnet), MAINNET_SEED.nativeAmount);
  assert.equal(last(testnet), TESTNET_SEED.nativeAmount);
});

test('indexerStatus reports each network own indexed tip', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.indexerStatus(undefined, { network: MAINNET }, ctx);
  const testnet = await resolvers.Query.indexerStatus(undefined, { network: TESTNET }, ctx);

  assert.equal(mainnet.network, MAINNET);
  assert.equal(testnet.network, TESTNET);
  assert.equal(mainnet.latestIndexedLedger, MAINNET_TIP);
  assert.equal(testnet.latestIndexedLedger, TESTNET_TIP);
});

// ── Custom schemas, which are registered per network ──────────────────────────

test('contractSchema returns the schema registered on that network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.contractSchema(undefined, { network: MAINNET, contractId: CONTRACT }, ctx);
  const testnet = await resolvers.Query.contractSchema(undefined, { network: TESTNET, contractId: CONTRACT }, ctx);

  assert.equal(mainnet?.events[0]?.name, MAINNET_SEED.eventName);
  assert.equal(testnet?.events[0]?.name, TESTNET_SEED.eventName);
  assert.equal(mainnet?.events[0]?.fields[0]?.type, 'i128');
  assert.equal(testnet?.events[0]?.fields[0]?.type, 'string');
});

test('customEvents reads against the schema of the requested network only', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.customEvents(undefined, { network: MAINNET, contractId: CONTRACT, event: MAINNET_SEED.eventName, limit: 10 }, ctx);
  assert.equal(mainnet.items.length, 1);
  assert.equal(mainnet.items[0]?.fields[0]?.value, MAINNET_SEED.nativeAmount);

  const testnet = await resolvers.Query.customEvents(undefined, { network: TESTNET, contractId: CONTRACT, event: TESTNET_SEED.eventName, limit: 10 }, ctx);
  assert.equal(testnet.items.length, 1);
  assert.equal(testnet.items[0]?.fields[0]?.value, TESTNET_SEED.marker);

  // Mainnet's event name does not exist on testnet: serving it would mean
  // answering from mainnet's schema.
  await assert.rejects(
    () => resolvers.Query.customEvents(undefined, { network: TESTNET, contractId: CONTRACT, event: MAINNET_SEED.eventName, limit: 10 }, ctx),
    /has no event/i
  );
});

// ── Nested fields inherit the parent row network ──────────────────────────────

test('Transaction fields resolve against the parent row network, not the primary', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const testnetTx = await resolvers.Query.transaction(undefined, { network: TESTNET, hash: TX_HASH }, ctx);
  assert.ok(testnetTx);

  const ledger = await resolvers.Transaction.ledgerData(testnetTx, undefined, ctx);
  const operations = await resolvers.Transaction.operations(testnetTx, undefined, ctx);
  const account = await resolvers.Transaction.account(testnetTx, undefined, ctx);

  assert.equal(ledger?.network, 'testnet');
  assert.deepEqual(operations.map(op => op.id), [OP_TAIL]);
  assert.equal(account?.sequence, TESTNET_SEED.accountSequence);
});

test('Operation fields resolve against the parent row network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const result = await resolvers.Query.operations(undefined, { network: TESTNET, account: ACCOUNT, limit: 10 }, ctx);
  const operation = result.items[0];
  assert.ok(operation);

  const transaction = await resolvers.Operation.transaction(operation, undefined, ctx);
  const account = await resolvers.Operation.account(operation, undefined, ctx);

  assert.equal(transaction?.memo, `${TESTNET_SEED.memo}-TAIL`);
  assert.equal(account?.sequence, TESTNET_SEED.accountSequence);
});

test('Account fields resolve against the parent row network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const testnetAccount = await resolvers.Query.account(undefined, { network: TESTNET, address: ACCOUNT }, ctx);
  assert.ok(testnetAccount);

  const transactions = await resolvers.Account.transactions(testnetAccount, { limit: 10 }, ctx);
  const operations = await resolvers.Account.operations(testnetAccount, { limit: 10 }, ctx);

  assert.deepEqual(transactions.map(tx => tx.hash).sort(), [TX_HASH, TX_TAIL].sort());
  assert.deepEqual(operations.map(op => op.id), [OP_HEAD]);
});

test('one context serves two networks in one document without sharing loader batches', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnetTx = await resolvers.Query.transaction(undefined, { network: MAINNET, hash: TX_HASH }, ctx);
  const testnetTx = await resolvers.Query.transaction(undefined, { network: TESTNET, hash: TX_HASH }, ctx);
  assert.ok(mainnetTx && testnetTx);

  // The same hash and the same ledger number on both chains: a loader batch
  // shared across networks would return whichever network's row it happened to
  // fetch.
  const [mainnetLedger, testnetLedger] = await Promise.all([
    resolvers.Transaction.ledgerData(mainnetTx, undefined, ctx),
    resolvers.Transaction.ledgerData(testnetTx, undefined, ctx),
  ]);
  assert.equal(mainnetTx.ledger, testnetTx.ledger, 'the seed must put both rows on the same sequence');
  assert.equal(mainnetLedger?.sequence, SHARED_LEDGER);
  assert.equal(testnetLedger?.sequence, SHARED_LEDGER);
  assert.equal(mainnetLedger?.network, 'mainnet');
  assert.equal(testnetLedger?.network, 'testnet');
});

// ── Keyset paging, where the cursor is a subquery ─────────────────────────────

test('transactions paging resolves the cursor within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const first = await resolvers.Query.transactions(undefined, { network: TESTNET, limit: 1 }, ctx);
  assert.deepEqual(first.items.map(tx => tx.hash), [TX_TAIL]);

  const second = await resolvers.Query.transactions(undefined, { network: TESTNET, limit: 1, cursor: first.pageInfo.cursor }, ctx);
  assert.deepEqual(second.items.map(tx => tx.hash), [TX_HASH]);
  assert.equal(second.items[0]?.network, 'testnet');
});

test('operations paging resolves the cursor within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  // Both networks hold an operation with the id OP_HEAD, at their own tips
  // (mainnet 990_050, testnet 990_020). The cursor carries the sort key in its
  // own network's sequence, so page two cannot be compared against mainnet's
  // row and repeat testnet's OP_HEAD.
  const first = await resolvers.Query.operations(undefined, { network: TESTNET, limit: 1 }, ctx);
  assert.deepEqual(first.items.map(op => op.id), [OP_HEAD]);
  assert.equal(first.items[0]?.network, 'testnet');

  const second = await resolvers.Query.operations(undefined, { network: TESTNET, limit: 1, cursor: first.pageInfo.cursor }, ctx);
  assert.deepEqual(second.items.map(op => op.id), [OP_TAIL], 'the page after the cursor must not repeat the cursor row');
  assert.equal(second.items[0]?.network, 'testnet');
  assert.equal(second.items[0]?.amount, TESTNET_SEED.nativeAmount);
});

test('asset-filtered operations paging resolves the cursor within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  // OP_HEAD is the only USDC operation on either network, and it sits at each
  // network's own tip. A cursor resolved against the other network's row makes
  // the boundary either too early (the row repeats) or too late (the page is
  // empty) — both are assertions rather than a "looks plausible" page.
  const mainnet = await resolvers.Query.operations(undefined, { network: MAINNET, asset: ASSET, limit: 10 }, ctx);
  assert.deepEqual(mainnet.items.map(op => op.id), [OP_HEAD]);

  const mainnetSecond = await resolvers.Query.operations(undefined, { network: MAINNET, asset: ASSET, limit: 10, cursor: mainnet.pageInfo.cursor }, ctx);
  assert.deepEqual(mainnetSecond.items, [], 'the row after the last one is empty, not a repeat');

  const testnet = await resolvers.Query.operations(undefined, { network: TESTNET, asset: ASSET, limit: 10 }, ctx);
  assert.deepEqual(testnet.items.map(op => op.id), [OP_HEAD]);

  const testnetSecond = await resolvers.Query.operations(undefined, { network: TESTNET, asset: ASSET, limit: 10, cursor: testnet.pageInfo.cursor }, ctx);
  assert.deepEqual(testnetSecond.items, [], 'a cursor must not page into the other network');
});

test('contract event paging resolves the cursor within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const first = await resolvers.Query.events(undefined, { network: TESTNET, contractId: CONTRACT, limit: 1 }, ctx);
  assert.equal(first.items.length, 1);

  const second = await resolvers.Query.events(undefined, { network: TESTNET, contractId: CONTRACT, limit: 1, cursor: first.pageInfo.cursor }, ctx);
  assert.deepEqual(second.items, []);
});

test('contract storage paging resolves the cursor within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const first = await resolvers.Query.contractStorageEntries(undefined, { network: TESTNET, contractId: CONTRACT, limit: 1 }, ctx);
  assert.equal(first.items.length, 1);

  const second = await resolvers.Query.contractStorageEntries(undefined, { network: TESTNET, contractId: CONTRACT, limit: 1, cursor: STORAGE_KEY }, ctx);
  assert.deepEqual(second.items, []);
});

test('custom event paging resolves the cursor within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();
  const args = { contractId: CONTRACT, event: TESTNET_SEED.eventName, limit: 1 };

  const first = await resolvers.Query.customEvents(undefined, { network: TESTNET, ...args }, ctx);
  assert.equal(first.items.length, 1);

  const second = await resolvers.Query.customEvents(undefined, { network: TESTNET, ...args, cursor: first.pageInfo.cursor }, ctx);
  assert.deepEqual(second.items, []);
});

// ── Subscriptions, which filter differently ───────────────────────────────────

/** A notifier whose stream the test feeds by hand. */
function fakeNotifier() {
  let push: (n: IndexedNotification) => void = () => {};
  let finish: () => void = () => {};
  const queue: IndexedNotification[] = [];
  let waiting: ((r: IteratorResult<IndexedNotification>) => void) | null = null;
  let done = false;

  const settle = (result: IteratorResult<IndexedNotification>) => {
    const resolve = waiting;
    waiting = null;
    resolve?.(result);
  };

  push = n => {
    if (done) return;
    if (waiting) settle({ value: n, done: false });
    else queue.push(n);
  };

  // Closing the source is what actually unwinds the subscription: the
  // generator is parked on a pending `next()`, and a return queued behind that
  // promise would not be seen until it resolved.
  finish = () => {
    done = true;
    settle({ value: undefined, done: true } as IteratorResult<IndexedNotification>);
  };

  const iterator: AsyncIterableIterator<IndexedNotification> = {
    [Symbol.asyncIterator]() {
      return iterator;
    },
    next: () => {
      if (done) return Promise.resolve({ value: undefined, done: true } as IteratorResult<IndexedNotification>);
      const buffered = queue.shift();
      if (buffered) return Promise.resolve({ value: buffered, done: false });
      return new Promise(resolve => {
        waiting = resolve;
      });
    },
    return: () => {
      finish();
      return Promise.resolve({ value: undefined, done: true } as IteratorResult<IndexedNotification>);
    },
    throw: () => {
      finish();
      return Promise.resolve({ value: undefined, done: true } as IteratorResult<IndexedNotification>);
    },
  };

  return { notifier: { subscribe: () => iterator } as unknown as LedgerNotifier, push, finish };
}

/**
 * Collect what a subscription yields, then close it.
 *
 * The stream is always closed, which matters beyond this file: a subscription
 * left parked on a pending `next()` holds the promise chain and any work it had
 * in flight for the rest of the run. That is load the other integration suites
 * run against the same database, and enough of it makes an unrelated
 * reconnect-timing test flaky.
 *
 * `expected` is a bound, not a wait: the outcome that matters most here is
 * *nothing* arriving, and a bound of zero means the loop would never end on its
 * own. So the empty case settles on the source closing after a short grace
 * period, which is what lets "this network's notification was dropped" be an
 * assertion rather than a hang.
 */
async function drain(
  stream: AsyncIterable<unknown>,
  close: () => void,
  expected: number,
  graceMs = 300
): Promise<unknown[]> {
  const received: unknown[] = [];
  const collected = (async () => {
    for await (const value of stream) {
      received.push(value);
      if (received.length >= expected) break;
    }
  })();

  if (expected > 0) await collected;
  else await Promise.race([collected, new Promise(resolve => setTimeout(resolve, graceMs))]);

  close();
  await collected.catch(() => {});
  return received;
}

const subscriptionResolvers = createSubscriptionResolvers();

test('newTransaction yields only the subscribed network rows', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const { notifier, push, finish } = fakeNotifier();
  const stream = subscriptionResolvers.newTransaction.subscribe(
    {},
    { network: TESTNET },
    { pool, notifier, registry } as SubscriptionContext
  );

  // The same ledger number on both chains, announced twice.
  push({ kind: 'ledger', ledger: SHARED_LEDGER, network: 'mainnet' });
  push({ kind: 'ledger', ledger: SHARED_LEDGER, network: 'testnet' });

  const received = (await drain(stream, finish, 1)) as { hash: string; memo: string }[];

  assert.equal(received.length, 1, 'exactly one network announcement should be acted on');
  assert.equal(received[0]?.hash, TX_HASH);
  assert.equal(received[0]?.memo, TESTNET_SEED.memo);
});

test('newTransaction drops another network notification before it reads any row', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const { notifier, push, finish } = fakeNotifier();
  const stream = subscriptionResolvers.newTransaction.subscribe(
    {},
    { network: TESTNET },
    { pool, notifier, registry } as SubscriptionContext
  );

  push({ kind: 'ledger', ledger: SHARED_LEDGER, network: 'mainnet' });

  // Nothing should arrive: the row read is what the first network filter
  // prevents, so an empty stream is the observable form of the claim.
  const received = await drain(stream, finish, 0);
  assert.deepEqual(received, []);
});

test('a notification without a network field is scoped to the subscribed network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const { notifier, push, finish } = fakeNotifier();
  // An indexer that predates per-network notifications writes one chain and
  // omits the field. Reading by ledger number alone would then return whichever
  // network's rows happen to be in the table.
  const stream = subscriptionResolvers.newTransaction.subscribe(
    {},
    { network: TESTNET },
    { pool, notifier, registry } as SubscriptionContext
  );

  push({ kind: 'ledger', ledger: SHARED_LEDGER });

  const received = (await drain(stream, finish, 1)) as { memo: string }[];
  assert.equal(received.length, 1);
  assert.equal(received[0]?.memo, TESTNET_SEED.memo);
});

test('accountActivity yields only the subscribed network operations', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const { notifier, push, finish } = fakeNotifier();
  const stream = subscriptionResolvers.accountActivity.subscribe(
    {},
    { network: TESTNET, address: ACCOUNT },
    { pool, notifier, registry } as SubscriptionContext
  );

  push({ kind: 'ledger', ledger: SHARED_LEDGER, network: 'mainnet' });
  push({ kind: 'ledger', ledger: SHARED_LEDGER, network: 'testnet' });

  const received = (await drain(stream, finish, 1)) as { id: string; amount: string | null }[];

  assert.equal(received.length, 1);
  assert.equal(received[0]?.id, OP_TAIL);
  assert.equal(received[0]?.amount, TESTNET_SEED.nativeAmount);
});


// ?? Extended Query fields (#381) ??????????????????????????????????????????????

test('accountSigners resolves within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.accountSigners(undefined, { network: MAINNET, address: ACCOUNT }, ctx);
  const testnet = await resolvers.Query.accountSigners(undefined, { network: TESTNET, address: ACCOUNT }, ctx);

  assert.equal(mainnet.find(s => s.key === SIGNER_KEY)?.weight, MAINNET_SEED.signerWeight);
  assert.equal(testnet.find(s => s.key === SIGNER_KEY)?.weight, TESTNET_SEED.signerWeight);
});

test('sponsoredAccounts resolves within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.sponsoredAccounts(undefined, { network: MAINNET, sponsorAddress: SPONSOR, limit: 10 }, ctx);
  const testnet = await resolvers.Query.sponsoredAccounts(undefined, { network: TESTNET, sponsorAddress: SPONSOR, limit: 10 }, ctx);

  assert.equal(mainnet.find(a => a.address === ACCOUNT)?.sequence, MAINNET_SEED.accountSequence);
  assert.equal(testnet.find(a => a.address === ACCOUNT)?.sequence, TESTNET_SEED.accountSequence);
});

test('contract resolves deployment details within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.contract(undefined, { network: MAINNET, contractId: CONTRACT }, ctx);
  const testnet = await resolvers.Query.contract(undefined, { network: TESTNET, contractId: CONTRACT }, ctx);

  assert.equal(mainnet?.wasmHash, MAINNET_SEED.wasmHash);
  assert.equal(testnet?.wasmHash, TESTNET_SEED.wasmHash);
});

test('contracts lists deployments only from the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.contracts(undefined, { network: MAINNET, limit: 20 }, ctx);
  const testnet = await resolvers.Query.contracts(undefined, { network: TESTNET, limit: 20 }, ctx);

  assert.equal(mainnet.find(c => c.contractId === CONTRACT)?.wasmHash, MAINNET_SEED.wasmHash);
  assert.equal(testnet.find(c => c.contractId === CONTRACT)?.wasmHash, TESTNET_SEED.wasmHash);
});

test('networkStats returns rollups only for the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();
  const range = { startTime: '2026-01-01T11:00:00Z', endTime: '2026-01-01T14:00:00Z', limit: 10 };

  const mainnet = await resolvers.Query.networkStats(undefined, { network: MAINNET, ...range }, ctx);
  const testnet = await resolvers.Query.networkStats(undefined, { network: TESTNET, ...range }, ctx);

  assert.equal(mainnet[0]?.transactionCount, MAINNET_SEED.rollupTxCount);
  assert.equal(testnet[0]?.transactionCount, TESTNET_SEED.rollupTxCount);
});


test('sponsoredAccountsPage resolves and paginates within the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const ctx = context();

  const mainnet = await resolvers.Query.sponsoredAccountsPage(undefined, { network: MAINNET, sponsorAddress: SPONSOR, limit: 10 }, ctx);
  const testnet = await resolvers.Query.sponsoredAccountsPage(undefined, { network: TESTNET, sponsorAddress: SPONSOR, limit: 10 }, ctx);

  assert.equal(mainnet.items.find(a => a.address === ACCOUNT)?.sequence, MAINNET_SEED.accountSequence);
  assert.equal(testnet.items.find(a => a.address === ACCOUNT)?.sequence, TESTNET_SEED.accountSequence);
  assert.ok(testnet.pageInfo.cursor);

  const nextTestnet = await resolvers.Query.sponsoredAccountsPage(undefined, {
    network: TESTNET,
    sponsorAddress: SPONSOR,
    limit: 10,
    cursor: testnet.pageInfo.cursor,
  }, ctx);
  assert.deepEqual(nextTestnet.items, []);
});

// ---------------------------------------------------------------------------
// Liquidity pools, effects, claimable balances and top accounts (#689-#692).
//
// Each block seeds the same keys on both networks with a different value per
// network, then asserts that a query for one network returns only that network's
// row, carrying that network's value. Removing the `network` filter from a query
// makes the other network's value show up in the result and fails the assertion.
// ---------------------------------------------------------------------------

const EXTRA_POOL = 'pool_isolation_lp';
const EXTRA_EFFECT = 'eff_isolation_lp';
const EXTRA_EFFECT_ACCOUNT = 'GEFFECT_ISOLATION';
const EXTRA_BALANCE = 'cb_isolation_lp';
const EXTRA_TOP_HASH = 'tx_isolation_top';
const TOP_MAIN_ONLY = 'GTOP_MAINNET_ONLY';
const TOP_TEST_ONLY = 'GTOP_TESTNET_ONLY';
const TOP_SHARED = 'GTOP_SHARED';

/** Per-network values. Each one is distinctive, so a leak shows up as a wrong number. */
const EXTRA_SPECS = [
  {
    network: 'mainnet',
    reserve: '1111.0000000',
    effectAmount: '5.0000000',
    claimableAmount: '11.0000000',
    operations: { [TOP_MAIN_ONLY]: 3, [TOP_SHARED]: 1 },
  },
  {
    network: 'testnet',
    reserve: '9999.0000000',
    effectAmount: '7.0000000',
    claimableAmount: '99.0000000',
    operations: { [TOP_TEST_ONLY]: 1, [TOP_SHARED]: 2 },
  },
] as const;

async function clearExtraRows(): Promise<void> {
  for (const network of ['mainnet', 'testnet']) {
    await pool.query(`DELETE FROM operations WHERE transaction_hash = $1 AND network = $2`, [EXTRA_TOP_HASH, network]);
    await pool.query(`DELETE FROM transactions WHERE hash = $1 AND network = $2`, [EXTRA_TOP_HASH, network]);
    await pool.query(`DELETE FROM liquidity_pools WHERE pool_id = $1 AND network = $2`, [EXTRA_POOL, network]);
    await pool.query(`DELETE FROM effects WHERE id = $1 AND network = $2`, [EXTRA_EFFECT, network]);
    await pool.query(`DELETE FROM claimable_balances WHERE balance_id = $1 AND network = $2`, [EXTRA_BALANCE, network]);
  }
}

async function seedExtraRows(): Promise<void> {
  await clearExtraRows();
  for (const spec of EXTRA_SPECS) {
    const n = spec.network;
    await pool.query(
      `INSERT INTO ledgers (sequence, closed_at, transaction_count, operation_count, network)
       VALUES ($1, NOW(), 1, 1, $2)
       ON CONFLICT (sequence, network) DO NOTHING`,
      [SHARED_LEDGER, n]
    );
    await pool.query(
      `INSERT INTO liquidity_pools (pool_id, asset_a, asset_b, fee_bp, reserve_a, reserve_b, total_shares, last_ledger, network)
       VALUES ($1, 'native', $2, 30, $3, '1.0000000', '1.0000000', $4, $5)
       ON CONFLICT (pool_id, network) DO UPDATE SET reserve_a = EXCLUDED.reserve_a`,
      [EXTRA_POOL, ASSET, spec.reserve, SHARED_LEDGER, n]
    );
    await pool.query(
      `INSERT INTO effects (id, paging_token, operation_id, ledger, account, type, type_i, created_at, details, network)
       VALUES ($1, 'pt-isolation', 'op_isolation_lp', $2, $3, 'account_credited', 2, '2026-01-01T12:00:00Z', $4::jsonb, $5)
       ON CONFLICT (id, network) DO UPDATE SET details = EXCLUDED.details`,
      [EXTRA_EFFECT, SHARED_LEDGER, EXTRA_EFFECT_ACCOUNT, JSON.stringify({ amount: spec.effectAmount, asset_type: 'native' }), n]
    );
    await pool.query(
      `INSERT INTO claimable_balances (balance_id, asset, amount, sponsor, claimants, status, created_ledger, created_at, network)
       VALUES ($1, 'native', $2, NULL, '[]'::jsonb, 'unclaimed', $3, '2026-01-01T12:00:00Z', $4)
       ON CONFLICT (balance_id, network) DO UPDATE SET amount = EXCLUDED.amount`,
      [EXTRA_BALANCE, spec.claimableAmount, SHARED_LEDGER, n]
    );
    await pool.query(
      `INSERT INTO transactions (hash, ledger, created_at, source_account, fee_charged, operation_count, successful, network)
       VALUES ($1, $2, '2026-01-01T12:00:00Z', $3, 100, 1, true, $4)
       ON CONFLICT (hash, network) DO NOTHING`,
      [EXTRA_TOP_HASH, SHARED_LEDGER, TOP_SHARED, n]
    );
    let index = 0;
    for (const [account, count] of Object.entries(spec.operations)) {
      for (let i = 0; i < count; i++) {
        index++;
        await pool.query(
          `INSERT INTO operations (id, type, transaction_hash, ledger, created_at, source_account, details, network)
           VALUES ($1, 'payment', $2, $3, '2026-01-01T12:00:00Z', $4, '{}'::jsonb, $5)
           ON CONFLICT (id, network) DO NOTHING`,
          [`op_isolation_top_${n}_${index}`, EXTRA_TOP_HASH, SHARED_LEDGER, account, n]
        );
      }
    }
  }
}

test('liquidity pools stay inside the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  await seedExtraRows();
  const ctx = context();

  const mainnet = await resolvers.Query.liquidityPool(undefined, { network: MAINNET, poolId: EXTRA_POOL }, ctx);
  const testnet = await resolvers.Query.liquidityPool(undefined, { network: TESTNET, poolId: EXTRA_POOL }, ctx);
  assert.ok(mainnet && testnet, 'both networks hold the pool');
  assert.ok(JSON.stringify(mainnet).includes('1111'), 'mainnet reserve is missing');
  assert.ok(!JSON.stringify(mainnet).includes('9999'), 'a mainnet pool query returned the testnet reserve');
  assert.ok(JSON.stringify(testnet).includes('9999'), 'testnet reserve is missing');
  assert.ok(!JSON.stringify(testnet).includes('1111'), 'a testnet pool query returned the mainnet reserve');

  const listed = await resolvers.Query.liquidityPools(undefined, { network: MAINNET, limit: 100 }, ctx);
  assert.ok(!JSON.stringify(listed).includes('9999'), 'the pool list for mainnet returned a testnet reserve');
});

test('effects stay inside the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  await seedExtraRows();
  const ctx = context();

  const mainnet = await resolvers.Query.effects(undefined, { network: MAINNET, account: EXTRA_EFFECT_ACCOUNT, limit: 10 }, ctx);
  const testnet = await resolvers.Query.effects(undefined, { network: TESTNET, account: EXTRA_EFFECT_ACCOUNT, limit: 10 }, ctx);

  assert.deepEqual(mainnet.items.map((e) => e.id), [EXTRA_EFFECT]);
  assert.deepEqual(testnet.items.map((e) => e.id), [EXTRA_EFFECT]);
  for (const item of mainnet.items) assert.equal(item.network, 'mainnet', 'a mainnet effects query returned a testnet effect');
  for (const item of testnet.items) assert.equal(item.network, 'testnet', 'a testnet effects query returned a mainnet effect');
  assert.ok(JSON.stringify(mainnet.items).includes(EXTRA_SPECS[0].effectAmount), 'mainnet effect amount is missing');
  assert.ok(!JSON.stringify(mainnet.items).includes(EXTRA_SPECS[1].effectAmount), 'a mainnet effects query returned the testnet amount');
  assert.ok(JSON.stringify(testnet.items).includes(EXTRA_SPECS[1].effectAmount), 'testnet effect amount is missing');
  assert.ok(!JSON.stringify(testnet.items).includes(EXTRA_SPECS[0].effectAmount), 'a testnet effects query returned the mainnet amount');
});

test('claimable balances stay inside the requested network', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  await seedExtraRows();
  const ctx = context();

  const mainnet = await resolvers.Query.claimableBalances(undefined, { network: MAINNET, includeClaimed: true, limit: 100 }, ctx);
  const testnet = await resolvers.Query.claimableBalances(undefined, { network: TESTNET, includeClaimed: true, limit: 100 }, ctx);

  const mainRows = mainnet.items.filter((b) => b.balanceId === EXTRA_BALANCE);
  const testRows = testnet.items.filter((b) => b.balanceId === EXTRA_BALANCE);
  assert.equal(mainRows.length, 1, 'the mainnet balance is missing or duplicated');
  assert.equal(testRows.length, 1, 'the testnet balance is missing or duplicated');
  assert.equal(mainRows[0]!.network, 'mainnet', 'a mainnet query returned the testnet balance');
  assert.equal(testRows[0]!.network, 'testnet', 'a testnet query returned the mainnet balance');
  assert.ok(JSON.stringify(mainnet.items).includes(EXTRA_SPECS[0].claimableAmount), 'mainnet amount is missing');
  assert.ok(!JSON.stringify(mainnet.items).includes(EXTRA_SPECS[1].claimableAmount), 'a mainnet query returned the testnet amount');
});

test('top accounts count only the requested network operations', { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  await seedExtraRows();
  const ctx = context();

  const mainnet = await resolvers.Query.topAccounts(undefined, { network: MAINNET, window: 'all', limit: 100 }, ctx);
  const testnet = await resolvers.Query.topAccounts(undefined, { network: TESTNET, window: 'all', limit: 100 }, ctx);
  const countOf = (rows: { account: string; operationCount: number }[], account: string) =>
    rows.find((r) => r.account === account)?.operationCount;

  // The shared account has 1 operation on mainnet and 2 on testnet.
  assert.equal(countOf(mainnet, TOP_SHARED), 1, 'mainnet counted the wrong operations for the shared account');
  assert.equal(countOf(testnet, TOP_SHARED), 2, 'testnet counted the wrong operations for the shared account');
  // Each network-only account appears only on its own network.
  assert.equal(countOf(mainnet, TOP_MAIN_ONLY), 3, 'mainnet-only account is missing or miscounted');
  assert.equal(countOf(testnet, TOP_MAIN_ONLY), undefined, 'a testnet top-accounts query returned a mainnet-only account');
  assert.equal(countOf(testnet, TOP_TEST_ONLY), 1, 'testnet-only account is missing or miscounted');
  assert.equal(countOf(mainnet, TOP_TEST_ONLY), undefined, 'a mainnet top-accounts query returned a testnet-only account');
});
