import type { ProcessPrismaClient } from "../prismaClient";

type Query = Pick<ProcessPrismaClient, "$queryRaw">;

/**
 * The advisory-lock key of identity creation. The room lock
 * (membershipTransaction.ts) uses class 1735615282 and the maintenance lock
 * (maintenance.ts) 1735615284.
 */
export const IDENTITY_COUNT_LOCK = 1735615286;

/**
 * Thrown when a creation that read the count under the shared lock found the
 * ceiling within reach: the caller runs the transaction again, and this
 * process creates under the exclusive lock until the count is well below the
 * ceiling again.
 */
export class IdentityCountNearCeiling extends Error {
  constructor() {
    super("Identity count near the ceiling; retrying under the exclusive lock");
  }
}

/** Whether this process creates under the exclusive lock (a hint only). */
let nearCeiling = false;

/**
 * The number of identity rows, read so that the calling transaction may
 * create one without the fleet ever holding more than `max`: replaces a
 * `count()` over the whole table in a serializable transaction, whose cost
 * grew with the table (12 ms of database CPU at 35,000 rows) and whose
 * predicate locks rolled back most concurrent creations.
 *
 * The count is the sum of "IdentityCount", which statement triggers on "Peer"
 * keep exact (migration 20261205000000_signaling_scale): 64 rows, so
 * concurrent creations do not wait on one another. It is read under a
 * transaction-level advisory lock on IDENTITY_COUNT_LOCK:
 *
 * - Far from the ceiling (count + max_connections < max), in shared mode, so
 *   any number of creations run at once. Each holds a database connection
 *   until it commits, so at most max_connections of them are in flight, and
 *   together they cannot take the count past `max`.
 * - Otherwise, in exclusive mode: the lock waits for every creation in flight
 *   to commit or roll back, and admits one creation at a time, so the count
 *   it reads is the count the insert will add to. The caller replaces
 *   inactive identities at the ceiling from this count, as before.
 *
 * A creation that finds the ceiling within reach under the shared lock throws
 * IdentityCountNearCeiling (it cannot take the exclusive lock while holding
 * the shared one); the caller retries at once, in exclusive mode.
 */
export const countIdentitiesForCreation = async (
  tx: Query,
  max: number,
): Promise<number> => {
  const exclusive = nearCeiling;
  if (exclusive)
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(${IDENTITY_COUNT_LOCK}::integer, 0)::text`;
  else
    await tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(${IDENTITY_COUNT_LOCK}::integer, 0)::text`;
  const [row] = await tx.$queryRaw<{ identities: bigint; slack: number }[]>`
    SELECT coalesce(sum(count), 0)::bigint AS identities,
           current_setting('max_connections')::integer AS slack
    FROM "IdentityCount"`;
  const identities = Number(row?.identities ?? 0);
  const far = identities + (row?.slack ?? 0) < max;
  if (!exclusive && !far) {
    nearCeiling = true;
    throw new IdentityCountNearCeiling();
  }
  if (exclusive && far) nearCeiling = false;
  return identities;
};
