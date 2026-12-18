import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import {
  extractStorageChanges,
  getStorageEntry,
  listStorageEntries,
  upsertStorageEntries,
  type ContractStorageEntry,
} from './contractStorage';

type QueryCall = { sql: string; params?: unknown[] };

/**
 * A pool stub. `respond` decides what each query returns or throws, so the
 * tests can drive the success, empty and database-error paths without Postgres.
 */
function fakePool(respond: (sql: string, params?: unknown[]) => { rows: unknown[] } | Promise<{ rows: unknown[] }>) {
  const calls: QueryCall[] = [];
  let released = 0;
  let connects = 0;
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return respond(sql, params);
    },
    release: () => {
      released += 1;
    },
  };
  const pool = {
    query: client.query,
    connect: async () => {
      connects += 1;
      return client;
    },
  } as unknown as Pool;
  return {
    pool,
    calls,
    released: () => released,
    connects: () => connects,
  };
}

const ENTRY: ContractStorageEntry = {
  contractId: 'CCONTRACT',
  storageKey: { symbol: 'balance' },
  storageValue: { i128: '42' },
  durability: 'persistent',
  lastChangedLedger: 100,
  createdAt: new Date('2026-01-01T00:00:00Z'),
};

describe('extractStorageChanges', () => {
  it('returns no changes for meta that cannot be parsed, and does not throw', () => {
    assert.deepEqual(extractStorageChanges('not-base64-xdr', 123), []);
  });

  it('returns no changes for meta that carries no contract data entries', () => {
    // Current scaffold: parsing is not implemented, so the result is always empty.
    assert.deepEqual(extractStorageChanges('', 1), []);
  });
});

describe('upsertStorageEntries', () => {
  it('does not touch the database when there is nothing to write', async () => {
    const stub = fakePool(() => ({ rows: [] }));
    await upsertStorageEntries(stub.pool, []);
    assert.equal(stub.connects(), 0);
    assert.equal(stub.calls.length, 0);
  });

  it('writes each entry inside one transaction and releases the client', async () => {
    const stub = fakePool(() => ({ rows: [] }));
    await upsertStorageEntries(stub.pool, [ENTRY, { ...ENTRY, durability: 'temporary' }]);

    const sql = stub.calls.map(c => c.sql.trim().split(/\s+/)[0]);
    assert.deepEqual(sql, ['BEGIN', 'INSERT', 'INSERT', 'COMMIT']);
    assert.deepEqual(stub.calls[1].params, [
      'CCONTRACT',
      JSON.stringify({ symbol: 'balance' }),
      JSON.stringify({ i128: '42' }),
      'persistent',
      100,
      ENTRY.createdAt,
    ]);
    assert.equal(stub.released(), 1);
  });

  it('rolls back, rethrows, and still releases the client when a write fails', async () => {
    const stub = fakePool((sql) => {
      if (sql.trim().startsWith('INSERT')) throw new Error('connection reset');
      return { rows: [] };
    });

    await assert.rejects(upsertStorageEntries(stub.pool, [ENTRY]), /connection reset/);

    const sql = stub.calls.map(c => c.sql.trim().split(/\s+/)[0]);
    assert.deepEqual(sql, ['BEGIN', 'INSERT', 'ROLLBACK']);
    assert.equal(stub.released(), 1);
  });
});

describe('getStorageEntry', () => {
  it('returns null when no row matches', async () => {
    const stub = fakePool(() => ({ rows: [] }));
    assert.equal(await getStorageEntry(stub.pool, 'CCONTRACT', { symbol: 'missing' }), null);
  });

  it('looks up the contract and the JSON-encoded key, and maps the row', async () => {
    const stub = fakePool(() => ({
      rows: [
        {
          contract_id: 'CCONTRACT',
          storage_key: JSON.stringify({ symbol: 'balance' }),
          storage_value: JSON.stringify({ i128: '42' }),
          durability: 'persistent',
          last_changed_ledger: 100,
          created_at: ENTRY.createdAt,
        },
      ],
    }));

    const entry = await getStorageEntry(stub.pool, 'CCONTRACT', { symbol: 'balance' });

    assert.deepEqual(stub.calls[0].params, ['CCONTRACT', JSON.stringify({ symbol: 'balance' })]);
    assert.deepEqual(entry, ENTRY);
  });

  it('propagates a database error', async () => {
    const stub = fakePool(() => {
      throw new Error('relation "contract_storage" does not exist');
    });
    await assert.rejects(getStorageEntry(stub.pool, 'CCONTRACT', {}), /does not exist/);
  });
});

describe('listStorageEntries', () => {
  it('uses a limit of 100 when none is given', async () => {
    const stub = fakePool(() => ({ rows: [] }));
    await listStorageEntries(stub.pool, 'CCONTRACT');
    assert.deepEqual(stub.calls[0].params, ['CCONTRACT', 100]);
  });

  it('passes an explicit limit and maps each row', async () => {
    const stub = fakePool(() => ({
      rows: [
        {
          contract_id: 'CCONTRACT',
          storage_key: JSON.stringify('a'),
          storage_value: JSON.stringify(1),
          durability: 'instance',
          last_changed_ledger: 7,
          created_at: ENTRY.createdAt,
        },
      ],
    }));

    const entries = await listStorageEntries(stub.pool, 'CCONTRACT', 5);

    assert.deepEqual(stub.calls[0].params, ['CCONTRACT', 5]);
    assert.deepEqual(entries, [
      {
        contractId: 'CCONTRACT',
        storageKey: 'a',
        storageValue: 1,
        durability: 'instance',
        lastChangedLedger: 7,
        createdAt: ENTRY.createdAt,
      },
    ]);
  });
});
