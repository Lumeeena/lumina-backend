import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import { runMigrateCommand } from './migrate';
import { loadMigrations } from './migrations';

function fakePool() {
  const queries: string[] = [];
  const client = {
    query: async (sql: string) => {
      queries.push(sql);
      return { rows: [] };
    },
    release: () => {},
  };
  const pool = { connect: async () => client, queries };
  return pool;
}

test('runMigrateCommand rejects anything other than up or status without touching the database', async () => {
  const pool = fakePool();
  await assert.rejects(runMigrateCommand('down', pool as unknown as Pool), /Usage: migrate <up\|status>/);
  await assert.rejects(runMigrateCommand(undefined, pool as unknown as Pool), /Usage: migrate <up\|status>/);
  assert.equal(pool.queries.length, 0);
});

test('runMigrateCommand status reports pending migrations and applies none', async () => {
  const pool = fakePool();
  const lines: string[] = [];
  await runMigrateCommand('status', pool as unknown as Pool, line => lines.push(line));

  const versions = loadMigrations().map(m => m.version);
  assert.ok(versions.length > 0);
  assert.deepEqual(lines, [
    'Applied: (none)',
    `Pending: ${versions.join(', ')}`,
  ]);
  assert.ok(!pool.queries.some(sql => /^\s*BEGIN/i.test(sql)), 'status must not open a migration transaction');
});
