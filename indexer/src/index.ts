/**
 * Lumina Indexer
 *
 * Polls Stellar Horizon for new ledgers and writes transactions and
 * operations to the PostgreSQL database defined in db/schema.sql.
 *
 * Architecture:
 *   Horizon API → Indexer → PostgreSQL ← GraphQL Server ← Frontend / API Consumers
 *
 * One polling loop runs per configured network, in the same process: each has
 * its own cursor, its own Horizon tip and its own account cache, and stamps
 * every row it writes with its own `network`. See networks.ts for how the
 * networks are declared and db.ts for why every write is keyed by them.
 *
 * Environment variables:
 *   NETWORKS              — Comma-separated networks to index (default: one network built from the flat variables)
 *   <NAME>_HORIZON_URL      — Horizon base URL for that network (required for every name in NETWORKS)
 *   <NAME>_SOROBAN_RPC_URL  — Soroban RPC endpoint; unset disables contract event indexing for that network
 *   <NAME>_NETWORK_PASSPHRASE — Network passphrase (defaults per network name)
 *   <NAME>_INDEXED_CONTRACT_IDS — Overrides INDEXED_CONTRACT_IDS for that network
 *   PRIMARY_NETWORK       — Which declared network is primary (default: the first one declared)
 *   HORIZON_URL           — Single-network deployments: the one Horizon base URL (default: mainnet)
 *   SOROBAN_RPC_URL       — Single-network deployments: Soroban RPC endpoint; unset disables contract event indexing
 *   DATABASE_URL          — PostgreSQL connection string
 *   START_LEDGER          — Ledger to begin indexing from if a network's DB is empty (default: that network's latest)
 *   BACKFILL_START_LEDGER — Optional start of historical ledger range to backfill backwards
 *   BACKFILL_END_LEDGER   — Optional end of historical ledger range (defaults to earliest indexed - 1)
 *   POLL_INTERVAL_MS      — How often to poll for new ledgers (default: 5000)
 *   LEDGER_RETRY_ATTEMPTS — Attempts per failing ledger before the cursor stops at it (default: 3)
 *   LEDGER_RETRY_BASE_MS  — Base retry delay in ms, doubled each attempt (default: 500)
 *   INDEXER_LEADER_LOCK   — 'false' disables the single-writer lock (default: on; see leaderLock.ts)
 *   INDEXER_LEADER_RETRY_MS — How often a standby retries the lock (default: 5000)
 *   INDEXED_CONTRACT_IDS  — Comma-separated contract IDs to index events for (requires a Soroban RPC URL)
 *   REGISTRY_CONTRACT_ID  — Lumina Registry contract every network polls by default (requires a Soroban RPC URL + REGISTRY_READ_ACCOUNT)
 *   REGISTRY_READ_ACCOUNT — Any funded account address used to simulate the registry's read calls (no secret key needed)
 *   <NAME>_REGISTRY_CONTRACT_ID / <NAME>_REGISTRY_READ_ACCOUNT — that network's own registry, overriding the two above
 *   <NAME>_REGISTRY_NETWORK_PASSPHRASE — Overrides the passphrase used for this network's registry simulation (default: that network's own)
 */

import {
  createPool,
  getAccountsNeedingRefresh,
  getEarliestIndexedLedger,
  getLatestIndexedEventLedger,
  getLatestIndexedLedger,
  getNextLedgerForAudit,
  getLedgerRowCounts,
  getLatestTradePagingToken,
  getOrInitBackfillProgress,
  getTrackedContractStorageKeys,
  indexLedger,
  insertContractEvents,
  insertRegistryActivity,
  insertCustomEvents,
  insertTrades,
  loadContractSchemas,
  markContractStorageEntriesArchived,
  upsertContractStorageEntries,
  updateBackfillProgress,
  enqueueLedgerRetry,
  recordContractStorageHistory,
  recordFailedLedger,
  findLedgerGaps,
  countLedgerGaps,
  getIndexerCursor,
  setIndexerCursor,
  countPendingDeadLetters,
  type Pools,
} from './db';
import { validateDatabaseSchema } from './validateSchema';
import { decodeEvents } from './customDecode';
import { loadConfig } from './config';
import { routineLogger, subsystem } from './logger';
import { RetryWorker } from './retryWorker';
import { refreshAccountQueueBatch } from './accountRefresh';
import { refreshIssuerMetadataBatch } from './assetIssuer';
import {
  contractEventsIndexed,
  customEventsDecoded,
  indexingErrors,
  ledgerIndexDuration,
  recordBackfillLedger,
  recordHorizonTip,
  recordIndexedLedger,
  recordLedgerGaps,
  accountCacheSize,
  sorobanEventsTruncated,
  contractsWatched,
  sorobanRetentionWindowExceeded,
  deadLetterQueueSize,
  horizonPaused,
  ledgerCountDiscrepancies,
} from './metrics';
import { findLedgerCountDiscrepancies, verifyAndRepairLedgerCounts } from './ledgerIntegrity';
import {
  aggregateNetworkStates,
  buildDebugConfiguration,
  startHealthServer,
  type NetworkState,
} from './health';
import { initTracing, shutdownTracing } from './tracing';
import {
  isRetentionEnabled,
  pruneExpiredData,
  retainedTables,
  sleep,
  type RetentionReport,
} from './retention';
import { initErrorTracking, captureException, shutdownErrorTracking } from './errorTracking';
import { LeaderLock } from './leaderLock';
import { getRetentionInfo, getContractStorageEntries } from './soroban';
import { getLatestLedgerSequence, getLedger, getLedgerOperations, getLedgerTransactions, getLedgerEffects, getTrades, getLiquidityPool, initializeHorizonClient } from './horizon';
import { getActiveContracts, resolveRegistryConfigs, type RegistryConfig } from './registry';
import { getEvents, getLatestLedgerSequence as getLatestRpcLedgerSequence, type ContractEvent } from './soroban';
import { RpcLedgerSource } from './rpcLedgers';
import type { HorizonEffect } from './horizon';
import { resolveNetworks, type NetworkConfig } from './networks';
import { HorizonUnavailableError } from '@lumina/shared';
import { flagLookalikeAssets } from './assetIssuer';

// Read version from package.json for logging
import { readFileSync } from 'fs';
import { join } from 'path';
const packageJson = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf-8'));
const VERSION = packageJson.version;

const log = subsystem('indexer');

// Routine success goes through `routine`, which samples (LOG_SAMPLE_RATE) and
// carries a `suppressed` count on every emitted line. Warnings and errors stay on
// `log`, which is never sampled.
const routine = routineLogger('indexer');

// Parsed and validated once at startup; exported values are environment-driven.
const config = loadConfig();

const HEALTH_PORT = parseInt(process.env['HEALTH_PORT'] ?? '9090', 10);

// Single-writer guard. On by default: two indexers on one database both walk
// the same cursors. INDEXER_LEADER_LOCK=false turns it off for a deliberate
// multi-writer setup, which nothing in this repo supports.
const LEADER_LOCK_ENABLED = process.env['INDEXER_LEADER_LOCK'] !== 'false';
const LEADER_RETRY_MS = parseInt(process.env['INDEXER_LEADER_RETRY_MS'] ?? '5000', 10);
let leader: LeaderLock | null = null;
let leaderLost = false;

const DATABASE_URL = config.databaseUrl;
const POLL_INTERVAL_MS = config.pollIntervalMs;
const INTEGRITY_AUDIT_INTERVAL_MS = 60_000;
const INTEGRITY_AUDIT_BATCH_SIZE = 20;
const INTEGRITY_AUDIT_WINDOW_SIZE = 100;
const START_LEDGER = config.startLedger;
const DB_WRITE_POOL_MAX = config.dbWritePoolMax;
const DB_READ_POOL_MAX = config.dbReadPoolMax;
const DB_POOL_IDLE_TIMEOUT = config.dbPoolIdleTimeoutMs;
const DB_POOL_CONNECTION_TIMEOUT = config.dbPoolConnectionTimeoutMs;

// Soroban contract event indexing is opt-in — unset by default, the indexer
// behaves exactly as it did before these were introduced. The RPC endpoint
// itself is per network (see networks.ts); the contract list is shared unless
// a network overrides it with <NAME>_INDEXED_CONTRACT_IDS, because the same
// deployment usually indexes different contract ids on each chain.
const INDEXED_CONTRACT_IDS = config.indexedContractIds;

// Registry-based discovery is opt-in on top of the opt-in event indexing above —
// unset, the indexer relies solely on the static INDEXED_CONTRACT_IDS list.
//
// It is resolved per network, because each chain has its own registry
// deployment. Discovery is per-loop from here on: one network's registry being
// unreachable leaves that network's contract list stale, and says nothing about
// any other network's.
const REGISTRY_POLL_EVERY_N_TICKS = Math.max(1, Math.round(config.registryPollIntervalMs / POLL_INTERVAL_MS));
const GAP_REPAIR_EVERY_N_TICKS = Math.max(1, Math.round(30000 / POLL_INTERVAL_MS));
const LOOKALIKE_SWEEP_EVERY_N_TICKS = Math.max(1, Math.round(300000 / POLL_INTERVAL_MS));
const POOL_STATE_REFRESH_EVERY_N_TICKS = LOOKALIKE_SWEEP_EVERY_N_TICKS;

// How long an account's Horizon data is considered fresh enough to skip
// re-fetching. Busy accounts (exchanges, bots) show up in most ledgers —
// without this, the indexer re-fetches the same accounts every ~5s and
// floods Horizon's per-IP rate limit, which then also breaks the GraphQL
// server's own account lookups sharing that limit. Kept per network: the
// account sequence on mainnet says nothing about the same address on testnet.
const ACCOUNT_CACHE_TTL_MS = config.accountCacheTtlMs;
const ACCOUNT_CACHE_MAX_SIZE = config.accountCacheMaxSize;

// getEvents' reported latestLedger is the RPC's chain-tip awareness, not a
// guarantee that ledger's events have finished being indexed internally —
// confirmed live: an event was missing from a response whose latestLedger
// was already past it, then present moments later at the same startLedger.
// Advancing the cursor straight to latestLedger + 1 can permanently skip
// events landing right at that boundary. Re-scanning the last few ledgers
// each poll is cheap and idempotent (insertContractEvents is ON CONFLICT
// DO NOTHING), so hold the cursor back by a small margin instead.
const EVENTS_SAFETY_LAG_LEDGERS = config.eventsSafetyLagLedgers;

// Maximum events to fetch per polling cycle to prevent one busy range from stalling the loop.
const MAX_EVENTS_PER_CYCLE = config.sorobanMaxEventsPerCycle;

// RPC ledger retention window — how far back the RPC can serve events.
const RETENTION_WINDOW_LEDGERS = config.sorobanRetentionWindowLedgers;

const RETENTION_WINDOWS = config.retentionWindows;
const RETENTION_PRUNE_INTERVAL_MS = config.retentionPruneIntervalMs;
const RETENTION_PRUNE_BATCH_SIZE = config.retentionPruneBatchSize;

// Two pools, sized independently. The split exists so a long-running read —
// a gap scan over the whole ledgers table, an integrity check — cannot take
// the connections the write path needs: a slow read used to stall indexing
// for a reason that had nothing to do with writing. Every standalone read
// runs on `readPool`, every mutating statement on `writePool`; both point at
// the same database, so the separation is of connection budget, not data.
const writePool = createPool(
  DATABASE_URL,
  {
    max: DB_WRITE_POOL_MAX,
    idleTimeoutMillis: DB_POOL_IDLE_TIMEOUT,
    connectionTimeoutMillis: DB_POOL_CONNECTION_TIMEOUT,
  },
  'write'
);
const readPool = createPool(
  DATABASE_URL,
  {
    max: DB_READ_POOL_MAX,
    idleTimeoutMillis: DB_POOL_IDLE_TIMEOUT,
    connectionTimeoutMillis: DB_POOL_CONNECTION_TIMEOUT,
  },
  'read'
);
const pools: Pools = { write: writePool, read: readPool };

let isShuttingDown = false;
let isLoopRunning = false;

/**
 * Everything one network's loop owns.
 *
 * Nothing here is shared with another network's loop: cursors, tips and
 * caches are per chain, and two chains sharing any of them would resume one
 * network's ledger numbering from the other's.
 */
interface NetworkLoop {
  network: NetworkConfig;
  /** Soroban RPC endpoint for this network; unset disables contract events. */
  sorobanRpcUrl: string | undefined;
  /** Contract ids to index events for: the global list, or this network's override. */
  staticContractIds: string[];
  /**
   * This network's registry, or `undefined` when it does not discover.
   *
   * Per loop rather than per deployment: each chain has its own registry
   * contract and its own read account, and a network without one simply keeps
   * its static list.
   */
  registry: RegistryConfig | undefined;
  state: NetworkState;
  cursor: number;
  eventsCursor: number;
  tradesCursor: string;
  loopTick: number;
  integrityCursor: number;
  lastIntegrityAuditAt: number;
  discoveredContractIds: string[];
  accountCache: Map<string, number>;
  accountCacheOrder: string[];
  retryWorker?: RetryWorker;
  /**
   * Set when `LEDGER_SOURCE=rpc`: ledgers come from Soroban RPC `getLedgers`
   * instead of Horizon, through the same write path and integrity checks.
   */
  ledgerSource?: RpcLedgerSource;
  /**
   * The in-flight account-refresh batch, if one is running.
   *
   * Held so the queue is drained by one batch at a time: each poll tick calls
   * scheduleAccountRefreshes, and without this a backlog would fan out into
   * concurrent batches racing each other for the same rows.
   */
  accountRefreshTask: Promise<void> | null;
  issuerMetadataTask: Promise<void> | null;
}

function createLoop(network: NetworkConfig, registries: Map<string, RegistryConfig>): NetworkLoop {
  const override = process.env[`${network.name.toUpperCase()}_INDEXED_CONTRACT_IDS`];
  let ledgerSource: RpcLedgerSource | undefined;
  if (config.ledgerSource === 'rpc') {
    if (!network.sorobanRpcUrl) {
      log.fatal(
        { network: network.name },
        'Configuration error: LEDGER_SOURCE=rpc needs a Soroban RPC URL for every network (SOROBAN_RPC_URL or <NAME>_SOROBAN_RPC_URL)'
      );
      process.exit(1);
    }
    ledgerSource = new RpcLedgerSource({
      rpcUrl: network.sorobanRpcUrl,
      networkPassphrase: network.networkPassphrase,
      batchSize: config.rpcLedgerBatchSize,
    });
  }
  return {
    network,
    ledgerSource,
    sorobanRpcUrl: network.sorobanRpcUrl,
    staticContractIds:
      override === undefined
        ? INDEXED_CONTRACT_IDS
        : override
            .split(',')
            .map(id => id.trim())
            .filter(Boolean),
    registry: registries.get(network.name),
    state: {
      network: network.name,
      latestIndexedLedger: 0,
      latestHorizonLedger: 0,
      lastIndexedAt: null,
      horizonPaused: false,
    },
    cursor: 0,
    eventsCursor: 0,
    tradesCursor: '',
    loopTick: 0,
    integrityCursor: 0,
    lastIntegrityAuditAt: 0,
    discoveredContractIds: [],
    accountCache: new Map<string, number>(),
    accountCacheOrder: [],
    accountRefreshTask: null,
    issuerMetadataTask: null,
  };
}

function pruneAccountCache(cache: Map<string, number>, order: string[], now: number): void {
  // First, remove expired entries
  for (const [address, fetchedAt] of cache) {
    if (now - fetchedAt > ACCOUNT_CACHE_TTL_MS) {
      cache.delete(address);
    }
  }
  // Rebuild order array to only contain valid entries
  const validOrder = order.filter(address => cache.has(address));
  order.length = 0;
  order.push(...validOrder);

  // Then, if still over size, evict LRU entries
  while (cache.size > ACCOUNT_CACHE_MAX_SIZE && order.length > 0) {
    const lruAddress = order.shift();
    if (lruAddress) cache.delete(lruAddress);
  }
}

/** The network's current tip, from whichever source ledgers are read from. */
function getLatestSourceLedger(loop: NetworkLoop): Promise<number> {
  return loop.ledgerSource
    ? loop.ledgerSource.getLatestLedgerSequence()
    : getLatestLedgerSequence(loop.network.horizonUrl);
}

/**
 * One ledger's records from the configured source. The RPC source yields the
 * same ledger, transaction and operation records as Horizon, but no effects:
 * those are Horizon's own computation.
 */
async function fetchLedgerRecords(loop: NetworkLoop, sequence: number) {
  if (loop.ledgerSource) {
    const decoded = await loop.ledgerSource.getLedger(sequence);
    return { ...decoded, effects: [] as HorizonEffect[] };
  }
  const [ledger, transactions, operations, effects] = await Promise.all([
    getLedger(loop.network.horizonUrl, sequence),
    getLedgerTransactions(loop.network.horizonUrl, sequence),
    getLedgerOperations(loop.network.horizonUrl, sequence),
    getLedgerEffects(loop.network.horizonUrl, sequence),
  ]);
  return { ledger, transactions, operations, effects };
}

async function fetchAndIndexLedger(loop: NetworkLoop, sequence: number, isBackfillMode = false): Promise<void> {
  const name = loop.network.name;
  log.debug({ network: name, ledger: sequence, isBackfill: isBackfillMode }, 'indexing ledger');

  const { ledger, transactions, operations, effects } = await fetchLedgerRecords(loop, sequence);

  // Absolute pool state is a Horizon lookup; an RPC-only indexer goes without it.
  const poolIds = loop.ledgerSource ? [] : [...new Set(operations
    .filter(op => op.type === 'liquidity_pool_deposit' || op.type === 'liquidity_pool_withdraw')
    .map(op => op.liquidity_pool_id as string).filter(Boolean))];
  const poolStates: Record<string, { fee_bp: number; reserves: Array<{ asset: string; amount: string }>; total_shares: string }> = {};
  await Promise.all(poolIds.map(async poolId => {
    try {
      poolStates[poolId] = await getLiquidityPool(loop.network.horizonUrl, poolId);
    } catch (err) {
      log.warn({ network: name, poolId, err: message(err) }, 'could not refresh absolute liquidity pool state');
    }
  }));

  const addresses = new Set<string>();
  for (const tx of transactions) addresses.add(tx.source_account);
  for (const op of operations) addresses.add(op.source_account);

  const now = Date.now();
  pruneAccountCache(loop.accountCache, loop.accountCacheOrder, now);
  const expiredAddresses = [...addresses].filter(address => {
    const fetchedAt = loop.accountCache.get(address);
    return fetchedAt === undefined || now - fetchedAt > ACCOUNT_CACHE_TTL_MS;
  });
  const addressesToFetch = await getAccountsNeedingRefresh(readPool, name, expiredAddresses, sequence);
  const stopTimer = ledgerIndexDuration.startTimer();
  await indexLedger(writePool, name, ledger, transactions, operations, effects, addressesToFetch, poolStates, loop.network.networkPassphrase);
  stopTimer();

  for (const address of expiredAddresses) {
    loop.accountCache.set(address, now);
    // Update LRU order: remove if exists, then add to end (most recent)
    const idx = loop.accountCacheOrder.indexOf(address);
    if (idx !== -1) loop.accountCacheOrder.splice(idx, 1);
    loop.accountCacheOrder.push(address);
  }
  accountCacheSize.set({ network: name }, loop.accountCache.size);
  scheduleAccountRefreshes(loop);

  if (isBackfillMode) {
    recordBackfillLedger(name, sequence, transactions.length, operations.length);
    routine.success(
      { network: name, ledger: sequence, transactions: transactions.length, operations: operations.length, effects: effects.length, mode: 'backfill' },
      'historical ledger backfilled'
    );
  } else {
    if (sequence > loop.state.latestIndexedLedger) {
      loop.state.latestIndexedLedger = sequence;
    }
    loop.state.lastIndexedAt = Date.now();
    recordIndexedLedger(name, sequence, transactions.length, operations.length);
    routine.success(
      { network: name, ledger: sequence, transactions: transactions.length, operations: operations.length, effects: effects.length },
      'ledger indexed'
    );
  }
}

async function auditOneLedger(loop: NetworkLoop, indexOne: (sequence: number) => Promise<boolean>): Promise<number | null> {
  const network = loop.network.name;
  const sequence = await getNextLedgerForAudit(readPool, network, loop.integrityCursor, INTEGRITY_AUDIT_WINDOW_SIZE);
  if (sequence === null) return null;

  const [ledger, actual] = await Promise.all([
    loop.ledgerSource
      ? loop.ledgerSource.getLedger(sequence).then(decoded => decoded.ledger)
      : getLedger(loop.network.horizonUrl, sequence),
    getLedgerRowCounts(readPool, network, sequence),
  ]);
  loop.integrityCursor = sequence;

  const expected = {
    transactions: ledger.successful_transaction_count + ledger.failed_transaction_count,
    operations: ledger.operation_count,
  };
  const detected = findLedgerCountDiscrepancies(expected, actual);
  if (detected.length === 0) return sequence;

  for (const discrepancy of detected) {
    ledgerCountDiscrepancies.inc({ network, entity: discrepancy.entity });
    log.warn(
      { network, ledger: sequence, entity: discrepancy.entity, expected: discrepancy.expected, actual: discrepancy.actual },
      'recent ledger count differs from Horizon; attempting repair'
    );
  }

  const result = await verifyAndRepairLedgerCounts(
    expected,
    actual,
    () => indexOne(sequence),
    () => getLedgerRowCounts(readPool, network, sequence)
  );
  if (result.remaining.length === 0) {
    log.info(
      { network, ledger: sequence, entities: detected.map(discrepancy => discrepancy.entity), repairSucceeded: result.repairSucceeded },
      'recent ledger count mismatch repaired'
    );
  } else {
    log.warn(
      {
        network,
        ledger: sequence,
        entities: result.remaining.map(discrepancy => discrepancy.entity),
        repairSucceeded: result.repairSucceeded,
      },
      'recent ledger count mismatch remains after repair attempt'
    );
  }
  return sequence;
}

async function auditRecentLedgers(loop: NetworkLoop, indexOne: (sequence: number) => Promise<boolean>): Promise<void> {
  const audited = new Set<number>();
  for (let count = 0; count < INTEGRITY_AUDIT_BATCH_SIZE; count++) {
    const sequence = await auditOneLedger(loop, indexOne);
    if (sequence === null || audited.has(sequence)) break;
    audited.add(sequence);
  }
}

/**
 * Computes retry backoff with equal jitter:
 * Half of the exponential backoff is deterministic to guarantee a minimum delay,
 * and the remaining half is jittered up to the ceiling.
 * The maximum delay is bounded by maxDelayMs.
 */
export function calculateBackoffWithJitter(
  baseMs: number,
  attempt: number,
  maxDelayMs = 30000,
  randomFn: () => number = Math.random
): number {
  if (baseMs <= 0) return 0;
  const ceiling = Math.min(maxDelayMs, baseMs * 2 ** (attempt - 1));
  const half = Math.floor(ceiling / 2);
  // Clamp so an injected randomFn returning exactly 1 lands on the ceiling
  // rather than ceiling + 1; Math.random() stays in [0, 1) either way.
  return Math.min(ceiling, half + Math.floor(randomFn() * (ceiling - half + 1)));
}

/** Records a ledger that exhausted its retries for the durable retry worker to pick up. */
export type EnqueueLedgerRetry = (
  network: string,
  sequence: number,
  error: string
) => Promise<void>;

/** Records a ledger that exhausted its retries in failed_ledgers. */
export type RecordFailedLedger = (
  network: string,
  sequence: number,
  error: string,
  attempts: number
) => Promise<void>;

export async function fetchAndIndexLedgerWithRetry(
  network: string,
  sequence: number,
  indexOne: (sequence: number) => Promise<void>,
  retryAttempts?: number,
  retryBaseMs?: number,
  // Injected rather than called directly so the retry path is testable without
  // a database — this function used to reach for the module pool on exhaustion,
  // which made "did it give up correctly" untestable without Postgres. Same
  // shape as accountRefresh's injected fetchAccount.
  enqueueRetry: EnqueueLedgerRetry = (net, seq, err) => enqueueLedgerRetry(writePool, net, seq, err),
  recordFailed?: RecordFailedLedger,
  sleepFn: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms))
): Promise<boolean> {
  const actualRetryAttempts = retryAttempts ?? config.ledgerRetryAttempts;
  const actualRetryBaseMs = retryBaseMs ?? config.ledgerRetryBaseMs;
  for (let attempt = 1; attempt <= actualRetryAttempts; attempt++) {
    try {
      await indexOne(sequence);
      return true;
    } catch (err) {
      if (attempt === actualRetryAttempts) {
        indexingErrors.inc({ loop: 'ledger' });
        const errorMsg = message(err);
        if (err instanceof HorizonUnavailableError) {
          log.warn({ network, ledger: sequence }, 'Horizon is unavailable; leaving ledger pending without marking it failed');
          return false;
        }
        log.error({ network, ledger: sequence, attempts: attempt, err: errorMsg }, 'giving up on ledger; recording failure and enqueueing for durable retry');
        // Deliberately allowed to throw: if the retry cannot be recorded the
        // ledger is unindexed and unrecorded, and letting the error propagate
        // is what keeps the cursor from advancing past it.
        if (recordFailed) {
          await recordFailed(network, sequence, errorMsg, attempt);
        } else {
          await recordFailedLedger(writePool, network, sequence, errorMsg, attempt).catch(() => {});
        }
        await enqueueRetry(network, sequence, errorMsg);
        return false;
      }
      const delay = calculateBackoffWithJitter(actualRetryBaseMs, attempt);
      log.warn(
        { network, ledger: sequence, attempt, maxAttempts: actualRetryAttempts, retryInMs: delay, err: message(err) },
        'ledger failed, retrying'
      );
      await sleepFn(delay);
    }
  }
  return false;
}

/**
 * Detects missing ledger sequence numbers below the tip and re-fetches them.
 * Updates the ledgerGapsCount metric before and after repair.
 *
 * The scans run on the read pool: counting and finding gaps window-scans the
 * whole `ledgers` table per network, and that is exactly the long read that
 * must not hold a connection the write path needs. The repairs themselves go
 * through `indexOne`, which writes on the write pool.
 */
export async function repairLedgerGaps(
  pools: Pools,
  network: string,
  indexOne: (sequence: number) => Promise<boolean>,
  batchLimit = 10
): Promise<{ detected: number; repaired: number }> {
  const initialGapCount = await countLedgerGaps(pools.read, network);
  recordLedgerGaps(network, initialGapCount);

  if (initialGapCount === 0) {
    return { detected: 0, repaired: 0 };
  }

  const gaps = await findLedgerGaps(pools.read, network, batchLimit);
  let repaired = 0;

  for (const seq of gaps) {
    if (isShuttingDown) break;
    log.info({ network, ledger: seq }, 'attempting gap repair for missing ledger');
    const success = await indexOne(seq);
    if (success) {
      repaired++;
      log.info({ network, ledger: seq }, 'gap repair successfully indexed ledger');
    } else {
      log.warn({ network, ledger: seq }, 'gap repair could not index ledger; leaving for next pass');
    }
  }

  const remainingGaps = await countLedgerGaps(pools.read, network);
  recordLedgerGaps(network, remainingGaps);

  return { detected: initialGapCount, repaired };
}


export async function runLedgerCatchUp(
  cursor: number,
  latest: number,
  indexOne: (sequence: number) => Promise<boolean>,
  onAdvanced: (cursor: number) => void = () => {}
): Promise<number> {
  for (let seq = cursor + 1; seq <= latest; seq++) {
    if (isShuttingDown) break;
    const indexed = await indexOne(seq);
    if (!indexed) break;
    cursor = seq;
    onAdvanced(cursor);
  }
  return cursor;
}

/**
 * Run one task per item, concurrently, and wait for every one of them.
 *
 * Each task is isolated: one that rejects is logged and the rest keep running.
 * `Promise.all` would still let the other loops run, but it rejects the wait as
 * a whole, so a single misbehaving chain would take the process down with it —
 * the exact opposite of what per-network isolation is for. The wait therefore
 * always resolves, and the only thing that ends the process is shutdown.
 */
export async function runIndependently<T>(
  items: T[],
  run: (item: T) => Promise<void>,
  describe: (item: T) => string = () => 'task'
): Promise<void> {
  await Promise.all(items.map(item =>
    run(item).catch((err: unknown) => {
      indexingErrors.inc({ loop: 'network' });
      log.error({ task: describe(item), err: message(err) }, 'loop exited with an error; the others keep running');
    })
  ));
}

/**
 * The registry's contract_id field is just an Address — nothing stops a
 * registrant from passing a G... account instead of a real C... contract
 * (we hit exactly this with our own test data). A single bad entry would
 * otherwise make the whole getEvents filter error out, breaking event
 * indexing for every other registered contract too.
 */
function isContractAddress(address: string): boolean {
  return /^C[A-Z0-9]{55}$/.test(address);
}

/** Refreshes the set of contract IDs discovered from this network's Lumina Registry, if it has one. */
async function pollRegistry(loop: NetworkLoop): Promise<void> {
  const registry = loop.registry;
  if (!registry || !loop.sorobanRpcUrl) return;
  try {
    const entries = await getActiveContracts(
      loop.sorobanRpcUrl,
      registry.contractId,
      registry.readAccount,
      registry.networkPassphrase
    );
    const invalid = entries.filter(id => !isContractAddress(id));
    if (invalid.length > 0) {
      log.warn({ network: loop.network.name, count: invalid.length, addresses: invalid }, 'registry discovery skipped non-contract addresses');
    }
    loop.discoveredContractIds = entries.filter(isContractAddress);
    routine.success({ network: loop.network.name, contracts: loop.discoveredContractIds.length }, 'registry discovery complete');
  } catch (err) {
    // Contained to this loop on purpose. A registry that is unreachable, or a
    // simulation that fails, must not stop this network from indexing ledgers
    // — and it must not become another loop's problem either, which is why the
    // previously discovered list is kept rather than cleared: the network keeps
    // indexing the contracts it already knows about, stale, instead of
    // silently dropping back to the static list mid-flight.
    // The metric keeps its existing `loop: 'registry'` label rather than
    // gaining a network dimension: it counts discovery failures, and the
    // network that failed is in the log line beside it.
    indexingErrors.inc({ loop: 'registry' });
    log.error({ network: loop.network.name, err: message(err) }, 'registry polling failed');
  }
}

/**
 * Fetches and stores contract events, tracking its own ledger cursor on
 * whatever network this loop's Soroban RPC points at — independent of the
 * Horizon loop's cursor, which may be a different chain entirely (e.g. mainnet
 * transactions alongside a testnet-deployed registry contract).
 */
async function pollContractEvents(loop: NetworkLoop): Promise<void> {
  const contractIds = [...new Set([...loop.staticContractIds, ...loop.discoveredContractIds])];
  const name = loop.network.name;
  contractsWatched.set({ network: name }, loop.sorobanRpcUrl ? contractIds.length : 0);
  if (!loop.sorobanRpcUrl || contractIds.length === 0) return;
  try {
    if (loop.eventsCursor === 0) {
      const dbCursor = await getIndexerCursor(readPool, name, 'events') ?? await getLatestIndexedEventLedger(readPool, name);
      if (dbCursor > 0) {
        loop.eventsCursor = dbCursor + 1;
      } else {
        // Match the Horizon indexer's own "fresh DB starts from latest" convention,
        // rather than guessing a backfill window — RPC getEvents silently returns
        // empty (no error) for startLedger values too far behind current, and how
        // far is "too far" is provider-specific and not worth hardcoding a guess at.
        loop.eventsCursor = await getLatestRpcLedgerSequence(loop.sorobanRpcUrl);
        log.info({ network: name, ledger: loop.eventsCursor }, 'contract event indexing starting from latest RPC ledger');
      }
    }

    // Check if cursor has fallen outside the RPC's retention window
    const retentionInfo = await getRetentionInfo(loop.sorobanRpcUrl);
    if (retentionInfo) {
      const oldestAvailable = retentionInfo.oldestLedger;
      if (loop.eventsCursor < oldestAvailable) {
        log.warn(
          { network: name, cursor: loop.eventsCursor, oldestAvailable, retentionWindowLedgers: RETENTION_WINDOW_LEDGERS },
          'Soroban event cursor is behind RPC retention window; skipping forward to oldest available ledger'
        );
        sorobanRetentionWindowExceeded.inc({ network: name });
        loop.eventsCursor = oldestAvailable;
      }
    }

    const { events, latestLedger, truncated } = await getEvents(
      loop.sorobanRpcUrl,
      contractIds,
      loop.eventsCursor,
      MAX_EVENTS_PER_CYCLE
    );
    if (events.length > 0) {
      routine.success({ network: name, events: events.length, fromLedger: loop.eventsCursor }, 'indexing contract events');
      contractEventsIndexed.inc(events.length);
      await insertContractEvents(writePool, name, events);
      await insertRegistryActivity(writePool, name, events);
      const lifecycle = new Set(['deactivated', 'deregistered']);
      loop.discoveredContractIds = loop.discoveredContractIds.filter(id =>
        !events.some(event => event.contractId === id && lifecycle.has(String(event.topics[0] ?? '').toLowerCase()))
      );
      await indexCustomEvents(loop, events);
    }
    if (truncated) {
      sorobanEventsTruncated.inc({ network: name });
      log.info(
        { network: name, eventsFetched: events.length, maxEventsPerCycle: MAX_EVENTS_PER_CYCLE },
        'Soroban event polling hit per-cycle limit; remaining events will be fetched in next cycle'
      );
    }
    loop.eventsCursor = Math.max(loop.eventsCursor, latestLedger - EVENTS_SAFETY_LAG_LEDGERS + 1);
    await setIndexerCursor(writePool, name, 'events', loop.eventsCursor);
  } catch (err) {
    indexingErrors.inc({ loop: 'contract-events' });
    log.error({ network: name, err: message(err) }, 'contract event polling failed');
  }
}

/**
 * Decode this batch against any registered per-contract schemas.
 *
 * Deliberately after the generic insert and in its own try/catch: custom
 * decoding is an addition on top of `contract_events`, so a broken schema — or
 * a `custom_events` table that has not been migrated yet — must never cost the
 * generic indexing that everything else depends on.
 *
 * Schemas are re-read each cycle rather than cached at startup, because
 * registration is a CLI write to the database and there is no signal the
 * indexer could receive. They are read per network: the same contract id can
 * decode differently on two chains, and `register-schema --network` decides
 * which one a schema belongs to.
 */
async function indexCustomEvents(loop: NetworkLoop, events: ContractEvent[]): Promise<void> {
  try {
    const schemas = await loadContractSchemas(readPool, loop.network.name);
    if (schemas.size === 0) return;

    const { decoded, failures } = decodeEvents(schemas, events);

    for (const failure of failures) {
      // A matched event that will not decode means the schema and the contract
      // have diverged — loud, because it is silently wrong data otherwise.
      customEventsDecoded.inc({ outcome: 'failed' });
      log.warn(
        { network: loop.network.name, eventId: failure.eventId, event: failure.eventName, reason: failure.reason },
        'custom schema decode failed; schema and contract have diverged'
      );
    }

    if (decoded.length > 0) {
      routine.success({ network: loop.network.name, decoded: decoded.length }, 'decoded events against custom schemas');
      customEventsDecoded.inc({ outcome: 'decoded' }, decoded.length);
      await insertCustomEvents(writePool, loop.network.name, decoded);
    }
  } catch (err) {
    indexingErrors.inc({ loop: 'custom-schema' });
    log.error({ network: loop.network.name, err: message(err) }, 'custom schema indexing failed; generic indexing unaffected');
  }
}

/**
 * Fetches and stores contract storage entries, and detects archival.
 *
 * The watch list is the union of every key this network has already indexed
 * (read back from the database, so a key is never silently dropped from it) and
 * the configured seed. A watched key the RPC stops returning is the archival
 * signal: Soroban archives a persistent entry once its TTL expires, so the entry
 * becomes inaccessible rather than deleted. It is therefore marked `archived`
 * rather than removed, which is what lets a client tell an archived entry (a row
 * with `state = 'archived'`) from an absent one (no row at all).
 *
 * Archival is only ever inferred from disappearance plus a prior `active`
 * observation — a seed key that has never been returned has no row and stays
 * `absent`, never mislabelled `archived`.
 */
async function pollContractStorage(loop: NetworkLoop): Promise<void> {
  if (!loop.sorobanRpcUrl) return;
  const name = loop.network.name;
  try {
    const tracked = await getTrackedContractStorageKeys(readPool, name);
    const keys = [...new Set([...tracked, ...config.indexedContractStorageKeys])];
    if (keys.length === 0) return;

    const { entries } = await getContractStorageEntries(loop.sorobanRpcUrl, keys);
    const returnedKeys = new Set(entries.map(entry => entry.key));

    if (entries.length > 0) {
      routine.success({ network: name, entries: entries.length }, 'indexed contract storage entries');
      await upsertContractStorageEntries(writePool, name, entries);
      await recordContractStorageHistory(writePool, name, entries);
    }

    // Watched keys the RPC did not return. Only those previously observed as
    // `active` are marked; the UPDATE's state guard makes the rest no-ops.
    const missing = keys.filter(key => !returnedKeys.has(key));
    if (missing.length > 0) {
      await markContractStorageEntriesArchived(writePool, name, missing);
    }
  } catch (err) {
    indexingErrors.inc({ loop: 'contract-storage' });
    log.error({ network: name, err: message(err) }, 'contract storage polling failed');
  }
}

/**
 * Ingests executed trades from Horizon's /trades endpoint.
 * Trades are where price discovery happens and cannot be inferred reliably
 * from operations alone because a single path payment or DEX operation
 * can cross multiple offers and produce multiple trade records.
 */
export async function pollTrades(loop: NetworkLoop): Promise<void> {
  const name = loop.network.name;
  try {
    if (!loop.tradesCursor) {
      const dbCursor = await getLatestTradePagingToken(readPool, name);
      if (dbCursor) {
        loop.tradesCursor = dbCursor;
      }
    }
    const trades = await getTrades(loop.network.horizonUrl, {
      cursor: loop.tradesCursor || undefined,
      order: 'asc',
      limit: 200,
    });
    if (trades.length > 0) {
      await insertTrades(writePool, name, trades);
      loop.tradesCursor = trades[trades.length - 1].paging_token;
      routine.success({ network: name, count: trades.length }, 'trades indexed');
    }
  } catch (err) {
    indexingErrors.inc({ loop: 'trades' });
    log.error({ network: name, err: message(err) }, 'trades polling failed');
  }
}

async function refreshLiquidityPoolStates(loop: NetworkLoop): Promise<void> {
  const { rows } = await readPool.query<{ pool_id: string }>(
    'SELECT pool_id FROM liquidity_pools WHERE network = $1', [loop.network.name]
  );
  for (const { pool_id: poolId } of rows) {
    try {
      const state = await getLiquidityPool(loop.network.horizonUrl, poolId);
      if (state.reserves.length !== 2) continue;
      await writePool.query(
        `UPDATE liquidity_pools SET reserve_a = $1::numeric, reserve_b = $2::numeric,
          total_shares = $3::numeric, fee_bp = $4, updated_at = NOW()
         WHERE pool_id = $5 AND network = $6`,
        [state.reserves[0]!.amount, state.reserves[1]!.amount, state.total_shares, state.fee_bp, poolId, loop.network.name]
      );
    } catch (err) {
      log.warn({ network: loop.network.name, poolId, err: message(err) }, 'liquidity pool state refresh failed');
    }
  }
}

/** Run one network's polling loop until the process shuts down. */
async function runNetworkLoop(loop: NetworkLoop): Promise<void> {
  const name = loop.network.name;

  // Cursor initialisation talks to the database and Horizon, so it can fail
  // too. It is retried inside the loop rather than thrown, so one network's bad
  // start never takes the others down with it.
  let initialised = false;
  const initCursor = async (): Promise<void> => {
    loop.cursor = await getIndexerCursor(readPool, name, 'forward') ?? await getLatestIndexedLedger(readPool, name);
    if (loop.cursor === 0 && START_LEDGER !== undefined) {
      loop.cursor = START_LEDGER - 1;
      log.info({ network: name, ledger: START_LEDGER }, 'starting from configured START_LEDGER');
    } else if (loop.cursor === 0) {
      loop.cursor = await getLatestSourceLedger(loop);
      log.info({ network: name, ledger: loop.cursor + 1 }, 'starting from latest ledger');
    } else {
      log.info({ network: name, ledger: loop.cursor + 1 }, 'resuming from ledger');
    }
    initialised = true;
  };

  scheduleAccountRefreshes(loop);

  const indexOne = (sequence: number): Promise<boolean> =>
    fetchAndIndexLedgerWithRetry(name, sequence, seq => fetchAndIndexLedger(loop, seq));

  const indexOneBackfill = (sequence: number): Promise<boolean> =>
    fetchAndIndexLedgerWithRetry(name, sequence, seq => fetchAndIndexLedger(loop, seq, true));

  // Backfill worker: walks historical ledgers backwards, independent of the forward cursor
  const runBackfillWorker = async (): Promise<void> => {
    const startLedger = config.backfillStartLedger;
    if (startLedger === undefined) {
      return;
    }

    // Wait until cursor has initialized so we know earliest indexed ledger if needed
    while (!initialised && !isShuttingDown) {
      await sleep(100);
    }
    if (isShuttingDown) return;

    let endLedger = config.backfillEndLedger;
    if (endLedger === undefined) {
      const earliest = await getEarliestIndexedLedger(readPool, name);
      if (earliest === 0) {
        log.warn({ network: name }, 'no indexed ledgers found to determine backfill end ledger; backfill skipped');
        return;
      }
      endLedger = earliest - 1;
    }

    if (startLedger > endLedger) {
      log.info({ network: name, startLedger, endLedger }, 'backfill start ledger is greater than end ledger; nothing to backfill');
      return;
    }

    const progress = await getOrInitBackfillProgress(writePool, name, startLedger, endLedger);
    if (progress.completedAt) {
      log.info({ network: name, startLedger, endLedger, completedAt: progress.completedAt }, 'backfill range already completed');
      return;
    }

    log.info(
      { network: name, startLedger, endLedger, currentLedger: progress.currentLedger },
      'starting backfill historical walk backwards'
    );

    let curr = progress.currentLedger;
    while (curr >= startLedger && !isShuttingDown) {
      try {
        const indexed = await indexOneBackfill(curr);
        if (!indexed) {
          log.warn({ network: name, ledger: curr }, 'backfill ledger failed, pausing before retry');
          await sleep(POLL_INTERVAL_MS);
          continue;
        }

        const nextLedger = curr - 1;
        await updateBackfillProgress(writePool, name, startLedger, endLedger, nextLedger);
        curr = nextLedger;
      } catch (err) {
        indexingErrors.inc({ loop: 'backfill' });
        log.error({ network: name, ledger: curr, err: message(err) }, 'error in backfill worker');
        await sleep(POLL_INTERVAL_MS);
      }
    }

    if (curr < startLedger) {
      log.info({ network: name, startLedger, endLedger }, 'backfill historical range completed successfully');
    }
  };

  // Start the retry worker for this network
  loop.retryWorker = new RetryWorker({
    pools,
    network: name,
    indexOne,
    pollIntervalMs: 30000, // Check retry queue every 30 seconds
  });
  
  // Run retry worker in background
  loop.retryWorker.start().catch(err => {
    log.error({ network: name, err: message(err) }, 'retry worker crashed');
  });

  // Run backfill worker in background
  runBackfillWorker().catch(err => {
    indexingErrors.inc({ loop: 'backfill' });
    log.error({ network: name, err: message(err) }, 'backfill worker crashed');
  });

  while (!isShuttingDown) {
    try {
      if (!initialised) {
        await initCursor();
        const initialGaps = await countLedgerGaps(readPool, name).catch(() => 0);
        recordLedgerGaps(name, initialGaps);
      }
      if (loop.registry && loop.loopTick % REGISTRY_POLL_EVERY_N_TICKS === 0) {
        await pollRegistry(loop);
      }
      if (loop.loopTick % GAP_REPAIR_EVERY_N_TICKS === 0) {
        await repairLedgerGaps(pools, name, indexOne).catch(err => {
          log.error({ network: name, err: message(err) }, 'gap repair pass failed');
        });
      }
      if (loop.loopTick % LOOKALIKE_SWEEP_EVERY_N_TICKS === 0) {
        await flagLookalikeAssets(writePool, name).catch(err => {
          log.error({ network: name, err: message(err) }, 'lookalike asset sweep failed');
        });
      }
      if (loop.loopTick % POOL_STATE_REFRESH_EVERY_N_TICKS === 0) {
        await refreshLiquidityPoolStates(loop);
      }
      loop.loopTick++;

      const latest = await getLatestSourceLedger(loop);
      loop.state.latestHorizonLedger = latest;
      horizonPaused.set({ network: name }, 0);
      loop.state.horizonPaused = false;
      recordHorizonTip(name, latest, loop.state.latestIndexedLedger || loop.cursor);

      loop.cursor = await runLedgerCatchUp(loop.cursor, latest, indexOne, advanced =>
        recordHorizonTip(name, latest, advanced)
      );
      deadLetterQueueSize.set({ network: name }, await countPendingDeadLetters(readPool, name));
      if (Date.now() - loop.lastIntegrityAuditAt >= INTEGRITY_AUDIT_INTERVAL_MS) {
        loop.lastIntegrityAuditAt = Date.now();
        try {
          await auditRecentLedgers(loop, indexOne);
        } catch (err) {
          indexingErrors.inc({ loop: 'integrity' });
          log.error({ network: name, err: message(err) }, 'sampled ledger integrity audit failed');
        }
      }

      if (isShuttingDown) break;
      await pollContractEvents(loop);
      await pollContractStorage(loop);
      await pollTrades(loop);
    } catch (err) {
      indexingErrors.inc({ loop: 'main' });
      if (err instanceof HorizonUnavailableError) {
        horizonPaused.set({ network: name }, 1);
        loop.state.horizonPaused = true;
        log.warn({ network: name }, 'all Horizon endpoints unavailable; pausing indexing until recovery');
        await sleep(POLL_INTERVAL_MS);
        continue;
      }
      log.error({ network: name, err: message(err) }, 'indexer loop error');
      if (err instanceof Error) {
        captureException(err, { loop: 'main', network: name, ledger: loop.cursor });
      }
    }

    if (isShuttingDown) break;
    scheduleAccountRefreshes(loop);
    scheduleIssuerMetadataRefresh(loop);
    await new Promise(r => setTimeout(r, config!.pollIntervalMs));
  }
  
  // Stop retry worker
  loop.retryWorker?.stop();
}

/**
 * One retention pass, wrapped so a failure is logged and the loop continues.
 *
 * A prune that throws — a lock it could not take within `lock_timeout` — must
 * not take the indexer down or stop future passes. Retrying an hour later is
 * the whole recovery strategy.
 */
export async function runRetentionOnce(): Promise<RetentionReport[]> {
  try {
    // Retention deletes on the write pool: it is a write, and its
    // `lock_timeout` already bounds how long it can contend with indexing.
    return await pruneExpiredData(writePool, RETENTION_WINDOWS, { batchSize: RETENTION_PRUNE_BATCH_SIZE });
  } catch (err) {
    indexingErrors.inc({ loop: 'retention' });
    log.error({ err: message(err) }, 'retention prune failed; will retry on the next interval');
    return [];
  }
}

/**
 * The pruning loop. Sleeps first so a long indexer backfill is not competing
 * with a prune for the first hour of the process's life — on a cold database
 * the backfill is the priority.
 */
async function runRetentionLoop(): Promise<void> {
  const tables = retainedTables(RETENTION_WINDOWS);
  log.info(
    { tables, intervalMs: RETENTION_PRUNE_INTERVAL_MS, batchSize: RETENTION_PRUNE_BATCH_SIZE },
    'retention pruning enabled'
  );
  while (!isShuttingDown) {
    await sleep(RETENTION_PRUNE_INTERVAL_MS);
    if (isShuttingDown) break;
    await runRetentionOnce();
  }
}

/**
 * Builds a one-off indexer for the primary network for the benchmark harness:
 * the same fetch-and-index path (with retries) as the main loop, without
 * starting the loop, health server or workers. The caller owns `pools` and
 * must end both.
 */
export function createBenchmarkIndexer() {
  initializeHorizonClient({
    minIntervalMs: config.horizonMinRequestIntervalMs,
    maxIntervalMs: config.horizonMaxRequestIntervalMs,
    authToken: config.horizonAuthToken,
    tipWeightFactor: config.horizonTipWeightFactor,
  });
  const { primary, networks } = resolveNetworks(process.env);
  const loop = createLoop(primary, resolveRegistryConfigs(networks));
  return {
    pools,
    horizonUrl: primary.horizonUrl,
    databaseUrl: redactUrl(DATABASE_URL),
    // Backfill mode: the benchmark replays historical ledgers, not the tip.
    indexOne: (sequence: number): Promise<boolean> =>
      fetchAndIndexLedgerWithRetry(primary.name, sequence, seq => fetchAndIndexLedger(loop, seq, true)),
  };
}

async function run() {
  initErrorTracking();
  initTracing();
  
  // Initialize the horizon client with config
  initializeHorizonClient({
    minIntervalMs: config.horizonMinRequestIntervalMs,
    maxIntervalMs: config.horizonMaxRequestIntervalMs,
    authToken: config.horizonAuthToken,
    tipWeightFactor: config.horizonTipWeightFactor,
  });

  // Fails loudly here rather than inside a loop: a misconfigured network
  // otherwise means one chain silently stops while the others keep indexing.
  const registry = resolveNetworks(process.env);
  // Same reasoning for the registries: a network naming a contract but no read
  // account would otherwise never discover, and look like an empty registry.
  const registries = resolveRegistryConfigs(registry.networks);
  const startedAt = Date.now();
  const loops = registry.networks.map(network => createLoop(network, registries));

  // Schema validation at startup if enabled — reads only, so the read pool.
  if (process.env['VALIDATE_SCHEMA_ON_STARTUP'] === 'true') {
    log.info('validating database schema on startup');
    try {
      await validateDatabaseSchema(readPool);
      log.info('schema validation passed');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error({ err: msg }, 'schema validation failed');
      if (process.env['FAIL_ON_SCHEMA_MISMATCH'] === 'true') {
        log.fatal('FAIL_ON_SCHEMA_MISMATCH is set, exiting');
        process.exit(1);
      }
    }
  }

  log.info(
    {
      version: VERSION,
      networks: loops.map(loop => loop.network.name),
      primary: registry.primary.name,
      database: redactUrl(DATABASE_URL),
      healthPort: HEALTH_PORT,
      dbWritePoolMax: DB_WRITE_POOL_MAX ?? 10,
      dbReadPoolMax: DB_READ_POOL_MAX ?? 10,
      dbPoolIdleTimeout: DB_POOL_IDLE_TIMEOUT ?? 10000,
      dbPoolConnectionTimeout: DB_POOL_CONNECTION_TIMEOUT ?? 0,
      retention: isRetentionEnabled(RETENTION_WINDOWS) ? RETENTION_WINDOWS : 'unlimited',
    },
    'lumina indexer starting'
  );

  startHealthServer({
    port: HEALTH_PORT,
    // The flat numbers describe the worst-off network; the per-network detail
    // rides alongside, so one stuck chain cannot hide behind a healthy one.
    getState: () => aggregateNetworkStates(startedAt, loops.map(loop => loop.state)),
    getDebugConfiguration: () => buildDebugConfiguration(
      config,
      registry.primary.name,
      loops.map(loop => ({
        network: loop.network.name,
        horizonUrl: loop.network.horizonUrl,
        sorobanRpcUrl: loop.sorobanRpcUrl,
        networkPassphrase: loop.network.networkPassphrase,
        cursor: loop.cursor,
        eventsCursor: loop.eventsCursor,
        latestIndexedLedger: loop.state.latestIndexedLedger,
        latestHorizonLedger: loop.state.latestHorizonLedger,
        watchedContracts: [...loop.staticContractIds, ...loop.discoveredContractIds],
        registryContractId: loop.registry?.contractId ?? null,
        discoveredContracts: loop.discoveredContractIds,
      }))
    ),
    pool: writePool,
    pools,
  });

  // A standby waits here, before any loop reads a cursor or calls Horizon.
  if (LEADER_LOCK_ENABLED) {
    leader = new LeaderLock({
      databaseUrl: DATABASE_URL,
      retryIntervalMs: LEADER_RETRY_MS,
      stopRequested: () => isShuttingDown,
      onLost: () => {
        leaderLost = true;
        void shutdown();
      },
    });
    const acquired = await leader.acquire();
    if (!acquired) {
      log.info('shutdown requested while waiting for the leader lock');
      return;
    }
  }

  if (isRetentionEnabled(RETENTION_WINDOWS)) {
    void runRetentionLoop();
  }

  isLoopRunning = true;
  await runIndependently(loops, loop => runNetworkLoop(loop));
  isLoopRunning = false;
}

async function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  log.info('shutting down indexer');

  setTimeout(() => {
    log.fatal('shutdown timeout exceeded, forcing exit');
    process.exit(1);
  }, 10000).unref();

  while (isLoopRunning) {
    await new Promise(r => setTimeout(r, 100));
  }

  await leader?.release();
  await Promise.all([writePool.end(), readPool.end()]);
  await shutdownTracing();
  await shutdownErrorTracking();
  // Exit non-zero after losing the lock, so a supervisor restarts this process
  // into standby rather than treating the stop as a clean exit.
  process.exit(leaderLost ? 1 : 0);
}

if (require.main === module) {
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  run().catch(err => {
    log.fatal({ err: message(err) }, 'fatal indexer error');
    process.exit(1);
  });
}

/** Errors are logged as a field, not interpolated, so they stay queryable. */
function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function scheduleAccountRefreshes(loop: NetworkLoop): void {
  if (loop.accountRefreshTask || isShuttingDown) return;

  let continueQueue = false;
  const task = (async () => {
    try {
      const result = await refreshAccountQueueBatch(
        pools,
        loop.network.name,
        loop.network.horizonUrl
      );
      continueQueue = result.hasMore;
      for (const failure of result.failures) {
        log.warn(
          { network: loop.network.name, address: failure.address, err: message(failure.error) },
          'account refresh failed; durable queue entry will be retried'
        );
      }
    } catch (err) {
      indexingErrors.inc({ loop: 'account-refresh' });
      log.error({ network: loop.network.name, err: message(err) }, 'account refresh worker failed');
    } finally {
      loop.accountRefreshTask = null;
      if (continueQueue && !isShuttingDown) scheduleAccountRefreshes(loop);
    }
  })();
  loop.accountRefreshTask = task;
}

function scheduleIssuerMetadataRefresh(loop: NetworkLoop): void {
  if (loop.issuerMetadataTask || isShuttingDown) return;
  const task = refreshIssuerMetadataBatch(pools.write, loop.network.name, loop.network.horizonUrl)
    .catch(err => log.warn({ network: loop.network.name, err: message(err) }, 'issuer metadata refresh batch failed'))
    .finally(() => { loop.issuerMetadataTask = null; });
  loop.issuerMetadataTask = task;
}

/** Redacts the password from a database URL for logging. */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) {
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return '(unparseable)';
  }
}
