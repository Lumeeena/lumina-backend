import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import { compareSchemas, validateDatabaseSchema } from './validateSchema';

const expected = {
  tables: new Map([['accounts', new Set(['id', 'balance'])]]),
  indexes: new Set(['accounts_balance_idx']),
};

test('compareSchemas reports nothing when live matches expected', () => {
  const live = {
    tables: new Map([['accounts', new Set(['id', 'balance', 'extra'])]]),
    indexes: new Set(['accounts_balance_idx', 'unrelated_idx']),
  };
  assert.deepEqual(compareSchemas(expected, live), []);
});

test('compareSchemas reports a missing table once and skips its columns', () => {
  const live = { tables: new Map<string, Set<string>>(), indexes: new Set(['accounts_balance_idx']) };
  const diffs = compareSchemas(expected, live);
  assert.deepEqual(diffs.map(d => d.type), ['missing_table']);
  assert.equal(diffs[0]!.table, 'accounts');
});

test('compareSchemas reports each missing column and missing index', () => {
  const live = {
    tables: new Map([['accounts', new Set(['id'])]]),
    indexes: new Set<string>(),
  };
  const diffs = compareSchemas(expected, live);
  assert.deepEqual(diffs.map(d => [d.type, d.column ?? d.index]), [
    ['missing_column', 'balance'],
    ['missing_index', 'accounts_balance_idx'],
  ]);
});

test('validateDatabaseSchema throws with every difference when the database is empty', async () => {
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  await assert.rejects(validateDatabaseSchema(pool), /Schema validation failed: .*Table "\w+" is missing/);
});
