/**
 * Token transfers for the `tokenTransfers` query (issue #590).
 *
 * Reads the `token_transfers` table the indexer fills from SEP-41 transfer,
 * mint, burn and clawback events (#589). Every row is one movement, newest
 * first, paginated by `(ledger, event_id)`.
 *
 * SQL follows docs/SQL_CONSTRUCTION.md: values are bound, identifiers fixed.
 */
import type { Pool } from 'pg';
import { GraphQLError } from 'graphql';
import { ERROR_CODES } from './errorCodes';
import { cursorCondition, KEYSETS } from './pagination';

/** Stored event types; the API spells them in uppercase. */
export const TOKEN_TRANSFER_TYPES = ['transfer', 'mint', 'burn', 'clawback'] as const;
export type TokenTransferType = (typeof TOKEN_TRANSFER_TYPES)[number];

export interface TokenTransferRow {
  event_id: string;
  contract_id: string;
  ledger: string | number;
  created_at: Date;
  paging_token: string;
  transaction_hash: string | null;
  event_type: string;
  from_address: string | null;
  to_address: string | null;
  amount: string;
  network: string;
  indexed_at: Date;
}

/** One token movement as the API returns it. */
export function mapTokenTransfer(row: TokenTransferRow) {
  return {
    network: row.network,
    eventId: row.event_id,
    contractId: row.contract_id,
    ledger: Number(row.ledger),
    createdAt: row.created_at.toISOString(),
    pagingToken: row.paging_token,
    transactionHash: row.transaction_hash,
    eventType: row.event_type.toUpperCase(),
    from: row.from_address,
    to: row.to_address,
    amount: row.amount,
    indexedAt: row.indexed_at.toISOString(),
  };
}

export type TokenTransfer = ReturnType<typeof mapTokenTransfer>;

export interface TokenTransferFilter {
  network: string;
  /** Token contract (`C...`) that emitted the movement. */
  contractId?: string | null;
  /** Address that sent or received the movement. */
  account?: string | null;
  /** Movement type; `TRANSFER`, `MINT`, `BURN` or `CLAWBACK`. */
  eventType?: string | null;
  /** Inclusive lower bound on the ledger sequence. */
  fromLedger?: number | null;
  /** Inclusive upper bound on the ledger sequence. */
  toLedger?: number | null;
  limit: number;
  cursor?: string | null;
}

const COLUMNS =
  'event_id, contract_id, ledger, created_at, paging_token, transaction_hash, event_type, from_address, to_address, amount, network, indexed_at';

/**
 * One page of token movements, newest first, resumed by `(ledger, event_id)`.
 *
 * Filters combine as AND. `account` matches either side of a movement, so an
 * address sees what it sent and what it received. With no filters this is the
 * network's recent token activity, served by `idx_token_transfers_ledger`.
 */
export async function getTokenTransfers(
  pool: Pick<Pool, 'query'>,
  filter: TokenTransferFilter
): Promise<TokenTransfer[]> {
  const contractId = filter.contractId?.trim() || null;
  const account = filter.account?.trim() || null;
  const eventType = filter.eventType?.trim().toLowerCase() || null;
  const fromLedger = filter.fromLedger ?? null;
  const toLedger = filter.toLedger ?? null;

  if (eventType && !(TOKEN_TRANSFER_TYPES as readonly string[]).includes(eventType)) {
    throw new GraphQLError(
      `Unsupported event type "${filter.eventType}". Expected one of ${TOKEN_TRANSFER_TYPES.join(', ')}.`,
      { extensions: { code: ERROR_CODES.BAD_USER_INPUT } }
    );
  }
  for (const ledger of [fromLedger, toLedger]) {
    if (ledger !== null && (!Number.isSafeInteger(ledger) || ledger < 1)) {
      throw new GraphQLError(`Ledger bounds must be positive integers; received ${ledger}.`, {
        extensions: { code: ERROR_CODES.BAD_USER_INPUT },
      });
    }
  }
  if (fromLedger !== null && toLedger !== null && fromLedger > toLedger) {
    throw new GraphQLError(
      `fromLedger (${fromLedger}) must be less than or equal to toLedger (${toLedger}).`,
      { extensions: { code: ERROR_CODES.BAD_USER_INPUT } }
    );
  }

  const params: unknown[] = [filter.network];
  const conditions = ['network = $1'];
  if (contractId) {
    params.push(contractId);
    conditions.push(`contract_id = $${params.length}`);
  }
  if (account) {
    params.push(account);
    const pos = params.length;
    conditions.push(`(from_address = $${pos} OR to_address = $${pos})`);
  }
  if (eventType) {
    params.push(eventType);
    conditions.push(`event_type = $${params.length}`);
  }
  if (fromLedger !== null) {
    params.push(fromLedger);
    conditions.push(`ledger >= $${params.length}`);
  }
  if (toLedger !== null) {
    params.push(toLedger);
    conditions.push(`ledger <= $${params.length}`);
  }
  const cursor = cursorCondition(params, KEYSETS.tokenTransfers, filter.cursor);
  if (cursor) conditions.push(cursor);
  params.push(filter.limit);

  const { rows } = await pool.query<TokenTransferRow>(
    `SELECT ${COLUMNS} FROM token_transfers WHERE ${conditions.join(' AND ')} ` +
      `ORDER BY ledger DESC, event_id DESC LIMIT $${params.length}`,
    params
  );
  return rows.map(mapTokenTransfer);
}
