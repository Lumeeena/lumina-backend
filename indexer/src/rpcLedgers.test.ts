import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RpcLedgerSource, decodeRpcLedger, formatAmount, type RpcLedgerRecord } from './rpcLedgers';
import { loadConfig } from './config';

/**
 * Real testnet ledgers (eight), each recorded from both Soroban RPC `getLedgers` and
 * Horizon (`/ledgers/{n}`, `/ledgers/{n}/transactions`,
 * `/ledgers/{n}/operations`, without `_links`). Together they cover twenty
 * operation types, sponsorship sandwiches, claimable balances, path payments
 * and Stellar Asset Contract transfers. See the fixture's `slimmed` note for
 * what was trimmed from the close meta to keep it small.
 */
interface Fixture {
  networkPassphrase: string;
  ledgers: Array<{
    rpc: RpcLedgerRecord;
    horizon: {
      ledger: Record<string, unknown>;
      transactions: Array<Record<string, unknown>>;
      operations: Array<Record<string, unknown>>;
    };
  }>;
}

const fixture = JSON.parse(
  readFileSync(join(__dirname, '__fixtures__', 'rpcLedgers.json'), 'utf8')
) as Fixture;

const TRANSACTION_COLUMNS = [
  'hash', 'ledger', 'created_at', 'source_account', 'source_account_sequence',
  'fee_charged', 'operation_count', 'successful', 'memo_type', 'memo',
];

function pick(row: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter(key => key in row).map(key => [key, row[key]]));
}

for (const { rpc, horizon } of fixture.ledgers) {
  test(`ledger ${rpc.sequence}: RPC and Horizon produce identical rows`, () => {
    const decoded = decodeRpcLedger(rpc, fixture.networkPassphrase);

    // The `ledgers` row.
    assert.deepEqual(decoded.ledger, horizon.ledger);

    // The `transactions` rows, plus the sequence number claimable balance ids need.
    assert.deepEqual(
      decoded.transactions.map(tx => pick(tx as unknown as Record<string, unknown>, TRANSACTION_COLUMNS)),
      horizon.transactions.map(tx => pick(tx, TRANSACTION_COLUMNS))
    );

    // The `operations` rows: the key columns and the whole `details` document.
    assert.equal(decoded.operations.length, horizon.operations.length);
    decoded.operations.forEach((operation, index) => {
      assert.deepEqual(operation, horizon.operations[index], `operation ${operation.id} (${operation.type})`);
    });
  });
}

test('the fixture covers the operation types the decoder maps', () => {
  const types = new Set(fixture.ledgers.flatMap(l => l.horizon.operations.map(op => op.type as string)));
  for (const type of [
    'create_account', 'payment', 'path_payment_strict_receive', 'path_payment_strict_send',
    'manage_sell_offer', 'manage_buy_offer', 'set_options', 'change_trust', 'account_merge',
    'manage_data', 'bump_sequence', 'create_claimable_balance', 'claim_claimable_balance',
    'begin_sponsoring_future_reserves', 'end_sponsoring_future_reserves', 'clawback',
    'set_trust_line_flags', 'invoke_host_function', 'extend_footprint_ttl', 'restore_footprint',
  ]) {
    assert.ok(types.has(type), `fixture has no ${type}`);
  }
});

test('failed transactions are counted but, as with Horizon, not returned', () => {
  for (const { rpc, horizon } of fixture.ledgers) {
    const decoded = decodeRpcLedger(rpc, fixture.networkPassphrase);
    assert.ok(decoded.transactions.every(tx => tx.successful));
    assert.equal(decoded.ledger.failed_transaction_count, horizon.ledger['failed_transaction_count']);
  }
});

test('a record whose metadata belongs to another ledger is rejected', () => {
  const [{ rpc }] = fixture.ledgers as [Fixture['ledgers'][number]];
  assert.throws(
    () => decodeRpcLedger({ ...rpc, sequence: rpc.sequence + 1 }, fixture.networkPassphrase),
    /metadata for ledger/
  );
});

test('formatAmount prints stroops as Horizon does', () => {
  assert.equal(formatAmount(0n), '0.0000000');
  assert.equal(formatAmount(1n), '0.0000001');
  assert.equal(formatAmount(100_000_000_000n), '10000.0000000');
  assert.equal(formatAmount('9223372036854775807'), '922337203685.4775807');
  assert.equal(formatAmount(-5n), '-0.0000005');
});

test('RpcLedgerSource fetches a batch once and serves the following ledgers from it', async () => {
  const records = fixture.ledgers.map(l => l.rpc).sort((a, b) => a.sequence - b.sequence);
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const source = new RpcLedgerSource({
    rpcUrl: 'http://rpc.invalid',
    networkPassphrase: fixture.networkPassphrase,
    batchSize: 5,
    call: async <T>(method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      const start = params['startLedger'] as number;
      return {
        ledgers: records.filter(r => r.sequence >= start).slice(0, 5),
        latestLedger: 99_999_999,
        oldestLedger: 1,
      } as unknown as T;
    },
  });

  const first = records[0]!;
  const second = records[1]!;
  assert.equal((await source.getLedger(first.sequence)).ledger.sequence, first.sequence);
  assert.equal((await source.getLedger(second.sequence)).ledger.sequence, second.sequence);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    method: 'getLedgers',
    params: { startLedger: first.sequence, pagination: { limit: 5 } },
  });
});

test('RpcLedgerSource reports a ledger outside the RPC retention window', async () => {
  const source = new RpcLedgerSource({
    rpcUrl: 'http://rpc.invalid',
    networkPassphrase: fixture.networkPassphrase,
    call: async <T>() => ({ ledgers: [], latestLedger: 2000, oldestLedger: 1000 }) as unknown as T,
  });
  await assert.rejects(source.getLedger(5), /no ledger 5 \(it serves 1000–2000\)/);
});

test('RpcLedgerSource reads the tip from getLatestLedger', async () => {
  const source = new RpcLedgerSource({
    rpcUrl: 'http://rpc.invalid',
    networkPassphrase: fixture.networkPassphrase,
    call: async <T>(method: string) => {
      assert.equal(method, 'getLatestLedger');
      return { sequence: 1234 } as unknown as T;
    },
  });
  assert.equal(await source.getLatestLedgerSequence(), 1234);
});

test('LEDGER_SOURCE defaults to horizon and accepts rpc', () => {
  delete process.env['LEDGER_SOURCE'];
  assert.equal(loadConfig().ledgerSource, 'horizon');
  process.env['LEDGER_SOURCE'] = 'RPC';
  try {
    const cfg = loadConfig();
    assert.equal(cfg.ledgerSource, 'rpc');
    assert.equal(cfg.rpcLedgerBatchSize, 10);
  } finally {
    delete process.env['LEDGER_SOURCE'];
  }
});
