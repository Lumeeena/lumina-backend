import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { graphql } from 'graphql';
import { makeExecutableSchema } from '@graphql-tools/schema';
import {
  getTokenTransfers,
  mapTokenTransfer,
  type TokenTransferRow,
} from './tokenTransfers';
import { createContext, resolvers } from './resolvers';
import { encodeCursor } from './pagination';

const ALICE = 'GALICETOKENACCOUNT';
const BOB = 'GBOBTOKENACCOUNT';
const CONTRACT = 'CAAZ6XOMTW4P3ELVQYYXEBJ5Q2YZ5ECNQ4JQKX4XQ7D4VQ2YQ6XQABC';
const OTHER_CONTRACT = 'CBBB6XOMTW4P3ELVQYYXEBJ5Q2YZ5ECNQ4JQKX4XQ7D4VQ2YQ6XQXYZ';
const CREATED = new Date('2026-01-01T00:00:00Z');
const INDEXED = new Date('2026-01-01T00:00:05Z');

function row(overrides: Partial<TokenTransferRow> = {}): TokenTransferRow {
  return {
    event_id: '0000000500-0000000001',
    contract_id: CONTRACT,
    ledger: '500',
    created_at: CREATED,
    paging_token: '0000000500-0000000001',
    transaction_hash: 'a'.repeat(64),
    event_type: 'transfer',
    from_address: ALICE,
    to_address: BOB,
    amount: '10000000',
    network: 'mainnet',
    indexed_at: INDEXED,
    ...overrides,
  };
}

// ─── Mapping ─────────────────────────────────────────────────────────────────

test('mapping uppercases the event type and keeps exact amounts as strings', () => {
  const transfer = mapTokenTransfer(row());
  assert.equal(transfer.eventType, 'TRANSFER');
  assert.equal(transfer.amount, '10000000');
  assert.equal(transfer.ledger, 500);
  assert.equal(transfer.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(transfer.indexedAt, '2026-01-01T00:00:05.000Z');
  assert.equal(transfer.from, ALICE);
  assert.equal(transfer.to, BOB);
});

test('mapping keeps null parties for mints, burns and clawbacks', () => {
  const mint = mapTokenTransfer(row({ event_type: 'mint', from_address: null }));
  assert.equal(mint.eventType, 'MINT');
  assert.equal(mint.from, null);
  assert.equal(mint.to, BOB);

  const burn = mapTokenTransfer(row({ event_type: 'burn', to_address: null }));
  assert.equal(burn.eventType, 'BURN');
  assert.equal(burn.from, ALICE);
  assert.equal(burn.to, null);

  const clawback = mapTokenTransfer(row({ event_type: 'clawback', to_address: null, transaction_hash: null }));
  assert.equal(clawback.eventType, 'CLAWBACK');
  assert.equal(clawback.transactionHash, null);
});

// ─── SQL ─────────────────────────────────────────────────────────────────────

function fakePool(rows: TokenTransferRow[] = []) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      return { rows };
    },
  };
  return { pool: pool as unknown as Pool, calls };
}

const SELECT =
  'SELECT event_id, contract_id, ledger, created_at, paging_token, transaction_hash, event_type, from_address, to_address, amount, network, indexed_at FROM token_transfers ';

test('contract filter: bound parameter, newest first, no OFFSET', async () => {
  const { pool, calls } = fakePool();
  await getTokenTransfers(pool, { network: 'mainnet', contractId: CONTRACT, limit: 20 });
  assert.equal(
    calls[0].sql,
    SELECT +
      'WHERE network = $1 AND contract_id = $2 ORDER BY ledger DESC, event_id DESC LIMIT $3'
  );
  assert.deepEqual(calls[0].params, ['mainnet', CONTRACT, 20]);
  assert.doesNotMatch(calls[0].sql, /mainnet|CAAZ6|OFFSET/i);
});

test('account filter matches sender or recipient with one bound value', async () => {
  const { pool, calls } = fakePool();
  await getTokenTransfers(pool, { network: 'mainnet', account: ALICE, limit: 20 });
  assert.equal(
    calls[0].sql,
    SELECT +
      'WHERE network = $1 AND (from_address = $2 OR to_address = $2) ' +
      'ORDER BY ledger DESC, event_id DESC LIMIT $3'
  );
  assert.deepEqual(calls[0].params, ['mainnet', ALICE, 20]);
  assert.doesNotMatch(calls[0].sql, /GALICE/);
});

test('contract and account filters combine as AND with keyset cursor', async () => {
  const { pool, calls } = fakePool();
  const cursor = encodeCursor('tokenTransfers', [500, '0000000500-0000000001']);
  await getTokenTransfers(pool, {
    network: 'testnet',
    contractId: CONTRACT,
    account: BOB,
    eventType: 'TRANSFER',
    fromLedger: 400,
    toLedger: 600,
    limit: 5,
    cursor,
  });
  assert.equal(
    calls[0].sql,
    SELECT +
      'WHERE network = $1 AND contract_id = $2 AND (from_address = $3 OR to_address = $3) ' +
      'AND event_type = $4 AND ledger >= $5 AND ledger <= $6 ' +
      'AND (ledger, event_id) < ($7::bigint, $8::text) ' +
      'ORDER BY ledger DESC, event_id DESC LIMIT $9'
  );
  assert.deepEqual(calls[0].params, ['testnet', CONTRACT, BOB, 'transfer', 400, 600, 500, '0000000500-0000000001', 5]);
  assert.doesNotMatch(calls[0].sql, /testnet|CAAZ6|GBOB|'transfer'|OFFSET/i);
});

test('blank filters are ignored and the default listing stays on the network index', async () => {
  const { pool, calls } = fakePool();
  await getTokenTransfers(pool, { network: 'mainnet', contractId: '  ', account: '', eventType: ' ', limit: 10 });
  assert.equal(
    calls[0].sql,
    SELECT + 'WHERE network = $1 ORDER BY ledger DESC, event_id DESC LIMIT $2'
  );
  assert.deepEqual(calls[0].params, ['mainnet', 10]);
});

test('a ledger range boundary with equal bounds is accepted', async () => {
  const { pool, calls } = fakePool();
  await getTokenTransfers(pool, { network: 'mainnet', fromLedger: 500, toLedger: 500, limit: 20 });
  assert.deepEqual(calls[0].params, ['mainnet', 500, 500, 20]);
  assert.match(calls[0].sql, /ledger >= \$2 AND ledger <= \$3/);
});

test('invalid filters and a foreign cursor are rejected before querying', async () => {
  const { pool, calls } = fakePool();
  await assert.rejects(
    getTokenTransfers(pool, { network: 'mainnet', eventType: 'swap', limit: 20 }),
    { extensions: { code: 'BAD_USER_INPUT' } }
  );
  await assert.rejects(
    getTokenTransfers(pool, { network: 'mainnet', fromLedger: 0, limit: 20 }),
    { extensions: { code: 'BAD_USER_INPUT' } }
  );
  await assert.rejects(
    getTokenTransfers(pool, { network: 'mainnet', toLedger: 10.5, limit: 20 }),
    { extensions: { code: 'BAD_USER_INPUT' } }
  );
  await assert.rejects(
    getTokenTransfers(pool, { network: 'mainnet', fromLedger: 600, toLedger: 500, limit: 20 }),
    { extensions: { code: 'BAD_USER_INPUT' } }
  );
  await assert.rejects(
    getTokenTransfers(pool, {
      network: 'mainnet',
      contractId: CONTRACT,
      limit: 20,
      cursor: encodeCursor('trades', ['x', 'y']),
    }),
    { extensions: { code: 'INVALID_CURSOR' } }
  );
  assert.equal(calls.length, 0);
});

// ─── End to end through the executable schema ────────────────────────────────

const schema = makeExecutableSchema({
  typeDefs: readFileSync(resolve(__dirname, 'schema.graphql'), 'utf8'),
  resolvers,
});

test('tokenTransfers query: filter by contract, page info, cursor round trip', async () => {
  const rows = [
    row({ event_id: '0000000700-0000000002', ledger: '700', contract_id: CONTRACT, event_type: 'mint', from_address: null }),
    row({ event_id: '0000000600-0000000001', ledger: '600', contract_id: CONTRACT, event_type: 'transfer', transaction_hash: null }),
  ];
  const { pool, calls } = fakePool(rows);
  const result = await graphql({
    schema,
    source: `{
      tokenTransfers(contractId: "${CONTRACT}", limit: 2) {
        items { eventId contractId ledger eventType from to amount createdAt indexedAt transactionHash network pagingToken }
        pageInfo { hasNextPage hasPreviousPage cursor startCursor endCursor }
      }
    }`,
    contextValue: createContext(pool),
  });
  assert.equal(result.errors, undefined, JSON.stringify(result.errors));
  const page = JSON.parse(JSON.stringify(result.data)).tokenTransfers;

  assert.deepEqual(
    page.items.map((t: { eventId: string; ledger: number; eventType: string; from: string | null }) => [t.eventId, t.ledger, t.eventType, t.from]),
    [
      ['0000000700-0000000002', 700, 'MINT', null],
      ['0000000600-0000000001', 600, 'TRANSFER', ALICE],
    ]
  );
  assert.equal(page.items[0].to, BOB);
  assert.equal(page.items[0].amount, '10000000');
  assert.equal(page.items[1].transactionHash, null);
  assert.equal(page.pageInfo.hasNextPage, true);
  assert.equal(page.pageInfo.hasPreviousPage, false);
  assert.deepEqual(calls[0].params, ['mainnet', CONTRACT, 2]);

  const next = await graphql({
    schema,
    source: `query($c: String) { tokenTransfers(contractId: "${CONTRACT}", cursor: $c) { items { eventId } } }`,
    variableValues: { c: page.pageInfo.cursor },
    contextValue: createContext(pool),
  });
  assert.equal(next.errors, undefined, JSON.stringify(next.errors));
  assert.deepEqual(calls[1].params, ['mainnet', CONTRACT, 600, '0000000600-0000000001', 20]);
});

test('tokenTransfers query: filter by account and report an empty final page', async () => {
  const { pool, calls } = fakePool([]);
  const result = await graphql({
    schema,
    source: `{
      tokenTransfers(account: "${ALICE}", eventType: TRANSFER, fromLedger: 100, toLedger: 200, limit: 5) {
        items { eventId }
        pageInfo { hasNextPage hasPreviousPage cursor startCursor endCursor }
      }
    }`,
    contextValue: createContext(pool),
  });
  assert.equal(result.errors, undefined, JSON.stringify(result.errors));
  const page = JSON.parse(JSON.stringify(result.data)).tokenTransfers;
  assert.deepEqual(page.items, []);
  assert.equal(page.pageInfo.hasNextPage, false);
  assert.equal(page.pageInfo.cursor, null);
  assert.deepEqual(calls[0].params, ['mainnet', ALICE, 'transfer', 100, 200, 5]);
  assert.match(calls[0].sql, /\(from_address = \$2 OR to_address = \$2\)/);
});

test('tokenTransfers query: rejects an oversized limit and a bad cursor', async () => {
  const { pool, calls } = fakePool();
  const ctx = createContext(pool);
  const tooLarge = await graphql({
    schema,
    source: `{ tokenTransfers(contractId: "${OTHER_CONTRACT}", limit: 101) { items { eventId } } }`,
    contextValue: ctx,
  });
  assert.equal(tooLarge.errors?.[0]?.extensions.code, 'BAD_USER_INPUT');

  const badCursor = await graphql({
    schema,
    source: `{ tokenTransfers(contractId: "${OTHER_CONTRACT}", cursor: "not-a-cursor") { items { eventId } } }`,
    contextValue: ctx,
  });
  assert.equal(badCursor.errors?.[0]?.extensions.code, 'INVALID_CURSOR');

  const badRange = await graphql({
    schema,
    source: `{ tokenTransfers(fromLedger: 20, toLedger: 10) { items { eventId } } }`,
    contextValue: ctx,
  });
  assert.equal(badRange.errors?.[0]?.extensions.code, 'BAD_USER_INPUT');

  const badEventType = await graphql({
    schema,
    source: `{ tokenTransfers(eventType: SWAP) { items { eventId } } }`,
    contextValue: ctx,
  });
  assert.ok(badEventType.errors && badEventType.errors.length > 0);

  assert.equal(calls.length, 0);
});
