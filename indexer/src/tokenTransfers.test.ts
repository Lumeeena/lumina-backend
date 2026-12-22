import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';
import { insertContractEvents, insertTokenTransfers } from './db';
import { decodeTokenTransfer, decodeTokenTransfers } from './tokenTransfers';
import type { ContractEvent } from './soroban';
import type { Pool } from 'pg';

type SqlInput = string | { text: string; values?: unknown[] };

const ACCOUNT = StrKey.encodeEd25519PublicKey(randomBytes(32));
const OTHER = StrKey.encodeEd25519PublicKey(randomBytes(32));
const CONTRACT = StrKey.encodeContract(randomBytes(32));

function topic(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

function tokenEvent(overrides: Partial<ContractEvent> = {}): ContractEvent {
  return {
    id: 'evt-1',
    type: 'contract',
    contractId: CONTRACT,
    ledger: 100,
    createdAt: '2026-01-01T00:00:00Z',
    pagingToken: 'token-1',
    topics: [topic('transfer'), topic(ACCOUNT), topic(OTHER)],
    value: 12345678901234567890n,
    transactionHash: 'a'.repeat(64),
    ...overrides,
  };
}

test('decodes a SEP-41 transfer into a typed token transfer', () => {
  const decoded = decodeTokenTransfer(tokenEvent());
  assert.deepEqual(decoded, {
    eventId: 'evt-1',
    contractId: CONTRACT,
    ledger: 100,
    createdAt: '2026-01-01T00:00:00Z',
    pagingToken: 'token-1',
    transactionHash: 'a'.repeat(64),
    type: 'transfer',
    from: ACCOUNT,
    to: OTHER,
    amount: '12345678901234567890',
  });
});

test('decodes mint, burn and clawback SEP-41 events', () => {
  const mint = decodeTokenTransfer(
    tokenEvent({ topics: [topic('mint'), topic(ACCOUNT), topic(OTHER)], value: 10n })
  );
  assert.equal(mint?.type, 'mint');
  assert.equal(mint?.from, null);
  assert.equal(mint?.to, OTHER);
  assert.equal(mint?.amount, '10');

  const burn = decodeTokenTransfer(
    tokenEvent({ topics: [topic('burn'), topic(OTHER)], value: 5n })
  );
  assert.equal(burn?.type, 'burn');
  assert.equal(burn?.from, OTHER);
  assert.equal(burn?.to, null);

  const clawback = decodeTokenTransfer(
    tokenEvent({ topics: [topic('clawback'), topic(ACCOUNT), topic(OTHER)], value: 7n })
  );
  assert.equal(clawback?.type, 'clawback');
  assert.equal(clawback?.from, OTHER);
  assert.equal(clawback?.to, null);
});

test('ignores events whose topics or payload do not match the standard shape', () => {
  assert.equal(decodeTokenTransfer(tokenEvent({ topics: [topic('swap'), topic(ACCOUNT), topic(OTHER)] })), null);
  assert.equal(decodeTokenTransfer(tokenEvent({ topics: [topic('transfer'), topic(ACCOUNT)] })), null);
  assert.equal(decodeTokenTransfer(tokenEvent({ topics: [topic('transfer'), topic('not-an-address'), topic(OTHER)] })), null);
  assert.equal(decodeTokenTransfer(tokenEvent({ value: { amount: '10' } })), null);
  assert.equal(decodeTokenTransfer(tokenEvent({ value: '10' })), null);
  assert.equal(decodeTokenTransfer(tokenEvent({ value: -1n })), null);
  assert.equal(decodeTokenTransfer(tokenEvent({ type: 'diagnostic' })), null);
});

test('decodeTokenTransfers keeps only valid token events', () => {
  const valid = tokenEvent();
  const invalid = tokenEvent({ id: 'evt-2', value: { amount: '10' } });
  const decoded = decodeTokenTransfers([valid, invalid]);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0]?.eventId, 'evt-1');
});

test('insertTokenTransfers is idempotent and keyed by event and network', async () => {
  const queries: string[] = [];
  const pool = {
    query: async (sql: SqlInput) => {
      queries.push(typeof sql === 'string' ? sql : sql.text);
      return { rows: [] };
    },
  } as unknown as Pool;
  const transfer = decodeTokenTransfer(tokenEvent())!;

  await insertTokenTransfers(pool, 'testnet', [transfer]);
  await insertTokenTransfers(pool, 'testnet', [transfer]);

  assert.equal(queries.length, 2);
  assert.match(queries[0]!, /INSERT INTO token_transfers/);
  assert.match(queries[0]!, /ON CONFLICT \(event_id, network\) DO NOTHING/);
  assert.equal(queries[0], queries[1]);
});

test('insertContractEvents writes decoded token transfers for token events', async () => {
  const queries: string[] = [];
  const values: unknown[][] = [];
  const pool = {
    query: async (sql: SqlInput) => {
      if (typeof sql === 'object' && 'values' in sql && sql.values) values.push(sql.values);
      queries.push(typeof sql === 'string' ? sql : sql.text);
      return { rows: [] };
    },
  } as unknown as Pool;

  await insertContractEvents(pool, 'testnet', [tokenEvent()]);

  const tokenInsert = queries.find(q => q.includes('INSERT INTO token_transfers'));
  assert.ok(tokenInsert);
  assert.match(tokenInsert, /ON CONFLICT \(event_id, network\) DO NOTHING/);
  const tokenValues = values.find(v => v.includes('transfer'));
  assert.ok(tokenValues);
  assert.equal(tokenValues[10], 'testnet');
  assert.equal(tokenValues[9], '12345678901234567890');
});
