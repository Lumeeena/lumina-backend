import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PREPARED_STATEMENTS } from './preparedStatements';

test('names the hot write-path statements', () => {
  assert.deepEqual(PREPARED_STATEMENTS, {
    INSERT_LEDGER: 'insert_ledger',
    INSERT_TRANSACTION: 'insert_transaction',
    INSERT_OPERATION: 'insert_operation',
    UPSERT_ACCOUNT: 'upsert_account',
    INSERT_CONTRACT_EVENT: 'insert_contract_event',
  });
});

test('every statement name is unique, since pg rejects a name reused for different text', () => {
  const names = Object.values(PREPARED_STATEMENTS);
  assert.equal(new Set(names).size, names.length);
});

test('every statement name is a non-empty lowercase snake_case identifier', () => {
  for (const name of Object.values(PREPARED_STATEMENTS)) {
    assert.match(name, /^[a-z][a-z0-9_]*$/);
  }
});
