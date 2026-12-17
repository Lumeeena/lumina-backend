import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INDEXED_CHANNEL, parseNotification } from './notifications';

test('the channel name is the compatibility surface the indexer publishes on', () => {
  assert.equal(INDEXED_CHANNEL, 'lumina_indexed');
});

test('parses a ledger notification with only the required fields', () => {
  const parsed = parseNotification(JSON.stringify({ kind: 'ledger', ledger: 120 }));
  assert.deepEqual(parsed, {
    kind: 'ledger',
    ledger: 120,
    network: undefined,
    transactions: undefined,
    operations: undefined,
    events: undefined,
    effects: undefined,
  });
});

test('keeps the optional counts and network from a full notification', () => {
  const parsed = parseNotification(
    JSON.stringify({ kind: 'events', ledger: 7, network: 'testnet', transactions: 2, operations: 3, events: 4, effects: 5 }),
  );
  assert.deepEqual(parsed, {
    kind: 'events',
    ledger: 7,
    network: 'testnet',
    transactions: 2,
    operations: 3,
    events: 4,
    effects: 5,
  });
});

test('treats a blank network as absent, for readers talking to an older indexer', () => {
  const parsed = parseNotification(JSON.stringify({ kind: 'ledger', ledger: 1, network: '   ' }));
  assert.equal(parsed?.network, undefined);
});

test('drops optional counts that are not finite numbers rather than rejecting the message', () => {
  const parsed = parseNotification(JSON.stringify({ kind: 'ledger', ledger: 9, transactions: 'lots', operations: null, events: 3 }));
  assert.equal(parsed?.transactions, undefined);
  assert.equal(parsed?.operations, undefined);
  assert.equal(parsed?.events, 3);
});

test('returns null for an empty or missing payload', () => {
  assert.equal(parseNotification(undefined), null);
  assert.equal(parseNotification(''), null);
});

test('returns null instead of throwing on malformed JSON', () => {
  assert.equal(parseNotification('{"kind":'), null);
});

test('returns null for an unknown kind from a newer indexer', () => {
  assert.equal(parseNotification(JSON.stringify({ kind: 'contract', ledger: 3 })), null);
});

test('returns null when the ledger is missing, not a number, or not finite', () => {
  assert.equal(parseNotification(JSON.stringify({ kind: 'ledger' })), null);
  assert.equal(parseNotification(JSON.stringify({ kind: 'ledger', ledger: '12' })), null);
  assert.equal(parseNotification(JSON.stringify({ kind: 'ledger', ledger: null })), null);
});

test('returns null for a JSON value that is not an object', () => {
  assert.equal(parseNotification('42'), null);
  assert.equal(parseNotification('null'), null);
});
