import type { ProcessPrismaClient } from "../prismaClient";

/**
 * The advisory-lock class of the fleet's periodic deletes; the second key
 * names the task. The room lock (membershipTransaction.ts) uses 1735615282.
 */
export const MAINTENANCE_LOCK = 1735615284;

/** The periodic deletes over shared tables, each under its own lock. */
export const MAINTENANCE_TASKS = Object.freeze({
  /** Aged PendingSignal rows and finished CreationWindow minutes (pubsub.ts). */
  routing: 1,
  /** Expired identities and empty rooms (roomRetention.ts). */
  retention: 2,
});

/**
 * How long one tick's transaction may take. A tick is a few bounded batches
 * (at most 10 of 1,000 rows for the age sweep, 1,000 rows for each
 * retention delete), each within the pool's 8-second statement timeout.
 */
const MAINTENANCE_TIMEOUT_MS = 30_000;

export type MaintenanceDatabase = Pick<ProcessPrismaClient, "$transaction">;
export type MaintenanceTransaction = Parameters<
  Parameters<ProcessPrismaClient["$transaction"]>[0]
>[0];

/**
 * Run one tick of a periodic delete over shared tables in a transaction that
 * first takes the task's transaction-level advisory lock, without waiting:
 * while one worker's tick holds it, every other worker's tick of the same
 * task skips, so N workers do not repeat each other's deletes. The lock ends
 * with the transaction, so a worker that dies mid-tick holds nothing.
 * Returns whether this worker did the work. A later tick of another worker
 * finds what is left, usually nothing, in one indexed read per delete.
 */
export const underMaintenanceLock = (
  db: MaintenanceDatabase,
  task: number,
  work: (tx: MaintenanceTransaction) => Promise<void>,
): Promise<boolean> =>
  db.$transaction(
    async (tx) => {
      const [row] = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(${MAINTENANCE_LOCK}::integer, ${task}::integer) AS locked`;
      if (!row?.locked) return false;
      await work(tx);
      return true;
    },
    { timeout: MAINTENANCE_TIMEOUT_MS },
  );
