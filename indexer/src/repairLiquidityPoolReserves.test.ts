import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repairLiquidityPools } from './repairLiquidityPoolReserves';

function silenceStdout<T>(fn: () => Promise<T>): Promise<T> {
  const original = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  return fn().finally(() => { process.stdout.write = original; });
}

function fakePool(poolIds: string[]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT pool_id')) return { rows: poolIds.map(pool_id => ({ pool_id })) };
      return { rows: [] };
    },
  };
}

function fakeHorizon(states: Record<string, unknown>) {
  const requested: string[] = [];
  return {
    requested,
    getLiquidityPool: async (poolId: string) => {
      requested.push(poolId);
      const state = states[poolId];
      if (!state) throw new Error(`unexpected pool ${poolId}`);
      return state;
    },
  };
}

const state = {
  id: 'p1',
  fee_bp: 30,
  total_shares: '500.0000000',
  reserves: [
    { asset: 'native', amount: '100.0000000' },
    { asset: 'USDC:GISSUER', amount: '250.0000000' },
  ],
};

test('repairLiquidityPools rewrites every pool on the network from Horizon state', async () => {
  const pool = fakePool(['p1']);
  const horizon = fakeHorizon({ p1: state });

  const repaired = await silenceStdout(() =>
    repairLiquidityPools(pool as never, horizon as never, 'testnet', 'https://horizon.example'));

  assert.equal(repaired, 1);
  assert.deepEqual(horizon.requested, ['p1']);
  assert.deepEqual(pool.calls[0]!.params, ['testnet']);
  const update = pool.calls[1]!;
  assert.match(update.sql, /UPDATE liquidity_pools/);
  assert.deepEqual(update.params, [
    'native', 'USDC:GISSUER', 30,
    '100.0000000', '250.0000000', '500.0000000', 'p1', 'testnet',
  ]);
});

test('repairLiquidityPools touches nothing when the network has no pools', async () => {
  const pool = fakePool([]);
  const horizon = fakeHorizon({});

  const repaired = await silenceStdout(() =>
    repairLiquidityPools(pool as never, horizon as never, 'testnet', 'https://horizon.example'));

  assert.equal(repaired, 0);
  assert.equal(pool.calls.length, 1);
  assert.deepEqual(horizon.requested, []);
});

test('repairLiquidityPools rejects a reserve set that is not a pair and writes nothing for it', async () => {
  const pool = fakePool(['p1']);
  const horizon = fakeHorizon({ p1: { ...state, reserves: [state.reserves[0]] } });

  await assert.rejects(
    silenceStdout(() => repairLiquidityPools(pool as never, horizon as never, 'testnet', 'https://horizon.example')),
    /invalid reserve set for pool p1/,
  );
  assert.equal(pool.calls.length, 1);
});
