/**
 * Retention policy for indexed history.
 *
 * Every row the indexer writes is kept forever by default, which is a decision
 * nobody has made deliberately: a deployment indexing mainnet accumulates
 * without bound and the first conversation about it happens when the disk
 * fills. This module makes that decision configurable per table, and defaults
 * every window to "unlimited" so an existing deployment changes nothing until
 * an operator opts in.
 *
 * ## What is and is not prunable
 *
 * Only the tables that record *history* are prunable. The tables holding
 * current state are deliberately excluded, and the reason is in the schema
 * rather than in this file:
 *
 *   - `contract_storage_entries` keeps archived entries as rows with
 *     `state = 'archived'` precisely so a client can tell "archived" apart from
 *     "absent" (no row at all). Pruning them would collapse that distinction.
 *   - `accounts`, `contract_schemas`, `api_keys` and `exports` are current state
 *     or configuration, not a log.
 *   - `account_state_history` is a log, so it is prunable. It is the one table
 *     keyed on wall-clock time: see "Chain time" below.
 *   - `account_refresh_queue` and `ledger_retry_queue` are work queues that drain
 *     themselves; a retention window would only delete pending work.
 *
 * ## Chain time, not index time
 *
 * Cutoffs compare against each table's chain-time column (`created_at`, and
 * `closed_at` for `ledgers`) rather than `indexed_at`. The exception is
 * `account_state_history`, whose rows describe a point in chain time only through
 * a ledger number, not a timestamp, so it is pruned on `recorded_at`, the time
 * the copy was stored. Its window is therefore "how long the indexer keeps a
 * copy", not "how far back `asOfLedger` reaches" in chain time. An indexer that fell
 * behind for a day and caught up would have written a week of chain history in
 * a single `indexed_at` window, and a policy expressed in "days indexed" would
 * delete it immediately. "Keep 30 days" has to mean 30 days of the chain.
 *
 * ## Prune order is necessary but not sufficient
 *
 * `operations` -> `transactions` -> `ledgers` is a foreign key chain with no
 * cascading, so the deletes have to run children-first. That alone does not make
 * a configuration work: order only decides which statement runs *first*, and a
 * table with no window contributes no statement to run first. A ledger window
 * with unlimited transactions would fail its delete on every round, so
 * `retentionWindowConflicts` refuses that combination at startup rather than
 * letting it look configured while never deleting a row.
 *
 * ## Not blocking indexing
 *
 * Three things keep the prune off the indexing path:
 *
 *   1. It runs on its own timer (`runRetentionLoop` in index.ts), never inside
 *      the ledger loop, so a slow prune cannot delay a ledger write.
 *   2. It takes a dedicated pool client with a `lock_timeout`, so if the
 *      indexer is holding locks on the rows being pruned the prune gives way
 *      and retries next round rather than making the indexer wait behind it.
 *   3. Row deletion is batched with a bounded batch size, so no single
 *      transaction grows large enough to bloat WAL or hold a long snapshot.
 *
 * ## Why there is no partition-drop fast path
 *
 * `operations` is the table worth expiring most, and dropping a partition costs
 * the same whether it holds a thousand rows or a billion, where the equivalent
 * DELETE costs time and WAL proportional to what it removes. It was range-
 * partitioned by ledger for exactly that reason, and the partitioning was
 * reverted when `network` had to be added to the primary key — see the note on
 * the table in db/schema.sql.
 *
 * So the prune is a batched DELETE against a plain table. It is deliberately
 * not written to also handle the partitioned case: code for a schema that
 * nothing has is code nothing exercises, and the DELETE is correct for the
 * schema that is actually deployed. If the partitioning comes back, the fast
 * path belongs in `pruneTable` and the ordering below already puts it in the
 * right place.
 */

import type { Pool, PoolClient } from 'pg';
import { subsystem } from './logger';
import { retentionPrunedRows } from './metrics';

const log = subsystem('retention');

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * How long a prune statement may wait for a lock before yielding to the indexer.
 *
 * Tuning: long enough to ride out the brief row locks of an ordinary ledger
 * write, so a prune is not abandoned by a momentary collision, but short enough
 * that a prune stuck behind a long indexer transaction fails fast and is
 * retried next round instead of holding its connection and queue position.
 * Giving way is cheap because pruning is idempotent and resumable.
 */
const PRUNE_LOCK_TIMEOUT_MS = 3_000;

/**
 * Upper bound on batches per table per round. A round that hits the cap leaves
 * the rest for the next interval, which is what "does not block indexing"
 * means in practice: the prune converges over several rounds instead of
 * monopolising the database on the first one.
 *
 * Tuning: with the default batch size of 10,000 rows this caps a round at
 * 200,000 rows per table — enough to keep up with steady-state ingest, while
 * bounding how long one round can run when first enabled on a large backlog.
 */
const MAX_BATCHES_PER_ROUND = 20;

/**
 * Rows deleted per statement when the caller does not pass `batchSize`.
 *
 * Tuning: large enough that per-statement overhead is amortised, small enough
 * that one transaction stays short and its WAL and row locks stay modest.
 */
const DEFAULT_BATCH_SIZE = 10_000;

/** The tables whose history may be pruned; see "What is and is not prunable" above. */
export type RetentionTable =
  | 'operations'
  | 'transactions'
  | 'contract_events'
  | 'custom_events'
  | 'ledgers'
  | 'account_state_history'
  | 'effects'
  | 'webhook_deliveries';

/** How to prune one table: its name and the chain-time column the cutoff applies to. */
export interface RetentionSpec {
  table: RetentionTable;
  /** Chain-time column the cutoff is compared against. */
  timeColumn: string;
}

/**
 * Prune order. Children before parents, because `operations` and `transactions`
 * carry foreign keys into each other and `transactions` into `ledgers`:
 * deleting a parent row first fails the FK. `contract_events`, `custom_events`,
 * and `effects` are independent leaves.
 */
export const RETENTION_SPECS: readonly RetentionSpec[] = [
  { table: 'operations', timeColumn: 'created_at' },
  { table: 'transactions', timeColumn: 'created_at' },
  { table: 'contract_events', timeColumn: 'created_at' },
  { table: 'custom_events', timeColumn: 'created_at' },
  { table: 'effects', timeColumn: 'created_at' },
  { table: 'ledgers', timeColumn: 'closed_at' },
  // No foreign keys reference or leave it, so its place in the order is free.
  // Wall-clock: see the module comment on chain time.
  { table: 'account_state_history', timeColumn: 'recorded_at' },
  // #579: webhook delivery history is a log like the rest — pruning it never
  // touches current state (webhook_registrations stays excluded) and it owns
  // no foreign keys, so its position in prune order is free.
  { table: 'webhook_deliveries', timeColumn: 'delivered_at' },
];

/** Prunable table names, in prune order (derived from `RETENTION_SPECS`). */
export const RETENTION_TABLES: readonly RetentionTable[] = RETENTION_SPECS.map(spec => spec.table);

/**
 * The foreign-key chain among the prunable tables, as `[parent, child]` pairs.
 *
 * None of these constraints cascade, so a parent row cannot be deleted while a
 * child row still references it — `DELETE FROM ledgers` fails outright while any
 * transaction for the same network and ledger survives. Prune order alone does
 * not prevent that: order only decides which statement runs *first*, and when
 * the child was never given a window there is nothing to run first, so the
 * parent's delete fails on every round and that window silently never applies.
 */
const FK_CHAIN: readonly (readonly [RetentionTable, RetentionTable])[] = [
  ['ledgers', 'transactions'],
  ['transactions', 'operations'],
];

/** Window lengths in days. `0` means "keep everything" — the default for all. */
export type RetentionWindows = Record<RetentionTable, number>;

/** Outcome of pruning one table in a single `pruneExpiredData` pass. */
export interface RetentionReport {
  table: RetentionTable;
  days: number;
  cutoff: Date;
  rowsPruned: number;
  /** True when the table was given no window and so was left alone. */
  skipped: boolean;
}

/** The window that keeps everything, used as the default for every table. */
export function unlimitedRetentionWindows(): RetentionWindows {
  return {
    operations: 0,
    transactions: 0,
    contract_events: 0,
    custom_events: 0,
    effects: 0,
    ledgers: 0,
    account_state_history: 0,
    webhook_deliveries: 0,
  };
}

/** True when at least one table has a window, i.e. there is anything to prune. */
export function isRetentionEnabled(windows: RetentionWindows): boolean {
  return RETENTION_TABLES.some(table => windows[table] > 0);
}

/** Tables with a window, in prune order. */
export function retainedTables(windows: RetentionWindows): RetentionTable[] {
  return RETENTION_TABLES.filter(table => windows[table] > 0);
}

/**
 * Windows that would make a prune fail on a foreign key, described as messages.
 *
 * A child has to be pruned at least as far back as its parent: deleting a ledger
 * needs every transaction in that ledger to be gone already, and deleting a
 * transaction needs every operation referencing it to be gone. So a child window
 * shorter than its parent's leaves rows in between that the parent's `DELETE`
 * cannot pass, and an absent child window — `0`, which means unlimited — leaves
 * all of them.
 *
 * Reported at startup rather than at prune time because the alternative is a
 * window that looks configured, logs no error, and never deletes anything.
 */
export function retentionWindowConflicts(windows: RetentionWindows): string[] {
  const problems: string[] = [];
  for (const [parent, child] of FK_CHAIN) {
    const parentDays = windows[parent] ?? 0;
    if (parentDays <= 0) continue;
    const childDays = windows[child] ?? 0;
    if (childDays >= parentDays) continue;
    problems.push(
      `RETENTION_${child.toUpperCase()}_DAYS must be at least RETENTION_${parent.toUpperCase()}_DAYS ` +
        `(${parentDays}), got ${childDays}` +
        (childDays === 0
          ? ' — 0 keeps every row, so the delete would fail on the foreign key and the window would never take effect'
          : ' — otherwise the rows in between still reference the parent rows being deleted')
    );
  }
  return problems;
}

/** The instant before which data is outside the window. */
export function retentionCutoff(days: number, now: number = Date.now()): Date {
  return new Date(now - days * MS_PER_DAY);
}

/**
 * Table and column names are not user input, but they still reach SQL as
 * identifiers because identifiers cannot be parameterised. Anything that is not a plain
 * unquoted identifier is refused rather than escaped, so a surprising catalog
 * value fails loudly instead of being interpolated.
 */
function isPlainIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function assertPlainIdentifier(name: string, what: string): string {
  if (!isPlainIdentifier(name)) {
    throw new Error(`Refusing to use ${what} as a SQL identifier: ${JSON.stringify(name)}`);
  }
  return name;
}

/**
 * Delete one batch of expired rows. Returns how many went.
 *
 * `ctid` is used as the batch key rather than the table's primary key because
 * that keeps one statement working for every table in RETENTION_SPECS, whose
 * keys differ (`(id, network)`, `(hash, network)`, `(event_id, event_name,
 * network)`, `(sequence, network)`). Under a concurrent update a row's ctid can
 * change between the scan and the delete, in which case it is simply left for
 * the next round — the alternative, re-checking each row, costs more than the
 * occasional repeat is worth.
 */
export async function deleteExpiredBatch(
  client: Pick<PoolClient, 'query'>,
  spec: RetentionSpec,
  cutoff: Date,
  batchSize: number
): Promise<number> {
  const table = assertPlainIdentifier(spec.table, 'a table name');
  const column = assertPlainIdentifier(spec.timeColumn, 'a column name');
  const result = await client.query<{ count: string }>(
    `DELETE FROM ${table}
      WHERE ctid IN (
        SELECT ctid FROM ${table} WHERE ${column} < $1 LIMIT $2
      )`,
    [cutoff, batchSize]
  );
  return Number(result.rowCount ?? 0);
}

/**
 * Prune one table: batched row deletes until the table is clean or the
 * per-round batch cap is reached.
 */
async function pruneTable(
  client: PoolClient,
  spec: RetentionSpec,
  days: number,
  batchSize: number,
  now: number
): Promise<RetentionReport> {
  const cutoff = retentionCutoff(days, now);
  const report: RetentionReport = {
    table: spec.table,
    days,
    cutoff,
    rowsPruned: 0,
    skipped: false,
  };

  for (let batch = 0; batch < MAX_BATCHES_PER_ROUND; batch += 1) {
    const deleted = await deleteExpiredBatch(client, spec, cutoff, batchSize);
    if (deleted === 0) break;
    report.rowsPruned += deleted;
    retentionPrunedRows.inc({ table: spec.table }, deleted);
    // The cap stops a huge backlog from monopolising the database in one
    // round; whatever is left is picked up by the next interval.
    if (batch === MAX_BATCHES_PER_ROUND - 1) {
      log.info({ table: spec.table, rowsPruned: report.rowsPruned }, 'retention batch cap reached; continuing next round');
    }
  }

  return report;
}

/**
 * Run one full retention pass over every table with a configured window.
 *
 * The pool client is taken for the duration of the pass and configured with a
 * `lock_timeout` so that a prune contending with the indexer is the thing that
 * waits. Without it the direction of the wait is decided by whichever
 * statement PostgreSQL happened to start first, and a large DELETE holding
 * `ROW EXCLUSIVE` would make ledger writes queue behind it — pruning would
 * then be the thing blocking indexing, which is the one outcome the issue
 * rules out.
 *
 * Non-obvious behaviour: tables with a window of `0` are not queried at all and
 * appear in the result with `skipped: true`; reports come back in prune order.
 * A lock timeout (or any other error) rejects the whole pass, but the client
 * is always released. `options.now` exists so tests can pin the cutoff.
 */
export async function pruneExpiredData(
  pool: Pool,
  windows: RetentionWindows,
  options: { batchSize?: number; now?: number } = {}
): Promise<RetentionReport[]> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const now = options.now ?? Date.now();
  const client = await pool.connect();
  try {
    await client.query(`SET lock_timeout = '${PRUNE_LOCK_TIMEOUT_MS}ms'`);
    const reports: RetentionReport[] = [];
    for (const spec of RETENTION_SPECS) {
      const days = windows[spec.table] ?? 0;
      if (days <= 0) {
        reports.push({
          table: spec.table, days, cutoff: retentionCutoff(0, now),
          rowsPruned: 0, skipped: true,
        });
        continue;
      }
      const report = await pruneTable(client, spec, days, batchSize, now);
      reports.push(report);
      if (report.rowsPruned > 0) {
        log.info(
          { table: report.table, days, cutoff: report.cutoff, rowsPruned: report.rowsPruned },
          'retention prune removed expired data'
        );
      }
    }
    return reports;
  } finally {
    client.release();
  }
}

/** Resolve after `ms` milliseconds; used to pace the retention loop between rounds. */
export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
