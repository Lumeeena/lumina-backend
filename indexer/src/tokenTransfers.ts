/**
 * Decoding SEP-41 token events from Soroban contract events.
 *
 * SEP-41 tokens emit four standard token-movement events:
 *
 *   transfer  topics: [transfer, from, to]     value: amount (i128)
 *   mint      topics: [mint, admin, to]        value: amount (i128)
 *   burn      topics: [burn, from]             value: amount (i128)
 *   clawback  topics: [clawback, admin, from]  value: amount (i128)
 *
 * Other contracts can emit events with the same topic names, so matching is
 * strict: the topic count, address types and integer payload must all match the
 * standard shape. Anything else is ignored rather than stored as a bad row.
 */
import { StrKey } from '@stellar/stellar-sdk';
import type { ContractEvent } from './soroban';

export type TokenTransferType = 'transfer' | 'mint' | 'burn' | 'clawback';
export type TokenTransferKind = TokenTransferType;

export interface TokenTransfer {
  eventId: string;
  contractId: string;
  ledger: number;
  createdAt: string;
  pagingToken: string;
  transactionHash: string | null;
  type: TokenTransferType;
  from: string | null;
  to: string | null;
  amount: string;
}

const TOKEN_TRANSFER_TYPES: readonly TokenTransferType[] = ['transfer', 'mint', 'burn', 'clawback'];

function isTokenTransferType(value: unknown): value is TokenTransferType {
  return typeof value === 'string' && (TOKEN_TRANSFER_TYPES as readonly string[]).includes(value);
}

/** Topics are stored JSON-encoded by the Soroban event decoder. */
function decodeTopic(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function isStellarAddress(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value);
  } catch {
    return false;
  }
}

function decodeAmount(value: unknown): string | null {
  if (typeof value === 'bigint') return value >= 0n ? value.toString() : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  return null;
}

/** Decode one contract event as a SEP-41 token movement, or null if it is not one. */
export function decodeTokenTransfer(event: ContractEvent): TokenTransfer | null {
  if (event.type !== 'contract') return null;
  if (event.topics.length < 2 || event.topics.length > 3) return null;

  const name = decodeTopic(event.topics[0]!);
  if (!isTokenTransferType(name)) return null;

  let from: string | null = null;
  let to: string | null = null;

  switch (name) {
    case 'transfer': {
      if (event.topics.length !== 3) return null;
      const source = decodeTopic(event.topics[1]!);
      const destination = decodeTopic(event.topics[2]!);
      if (!isStellarAddress(source) || !isStellarAddress(destination)) return null;
      from = source;
      to = destination;
      break;
    }
    case 'mint': {
      if (event.topics.length !== 3) return null;
      const admin = decodeTopic(event.topics[1]!);
      const destination = decodeTopic(event.topics[2]!);
      if (!isStellarAddress(admin) || !isStellarAddress(destination)) return null;
      to = destination;
      break;
    }
    case 'burn': {
      if (event.topics.length !== 2) return null;
      const source = decodeTopic(event.topics[1]!);
      if (!isStellarAddress(source)) return null;
      from = source;
      break;
    }
    case 'clawback': {
      if (event.topics.length !== 3) return null;
      const admin = decodeTopic(event.topics[1]!);
      const source = decodeTopic(event.topics[2]!);
      if (!isStellarAddress(admin) || !isStellarAddress(source)) return null;
      from = source;
      break;
    }
  }

  const amount = decodeAmount(event.value);
  if (amount === null) return null;

  return {
    eventId: event.id,
    contractId: event.contractId,
    ledger: event.ledger,
    createdAt: event.createdAt,
    pagingToken: event.pagingToken,
    transactionHash: event.transactionHash,
    type: name,
    from,
    to,
    amount,
  };
}

/** Decode the SEP-41 token events in a batch, skipping non-token events. */
export function decodeTokenTransfers(events: ContractEvent[]): TokenTransfer[] {
  const transfers: TokenTransfer[] = [];
  for (const event of events) {
    const transfer = decodeTokenTransfer(event);
    if (transfer) transfers.push(transfer);
  }
  return transfers;
}

export const decodeSep41Event = decodeTokenTransfer;
export const decodeSep41Events = decodeTokenTransfers;
export const decodeTokenTransferEvents = decodeTokenTransfers;
export const extractTokenTransfers = decodeTokenTransfers;
