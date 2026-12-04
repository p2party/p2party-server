import type { ProcessPrismaClient } from "../prismaClient";
import { admissionLimits } from "../utils/admission";
import { OverloadRefusal } from "../utils/socketAuth";

type Query = Pick<ProcessPrismaClient, "$queryRaw">;

/** The most shards one kind's minute is split into. */
export const CREATION_WINDOW_SHARDS = 16;

/**
 * Shard `shard`'s share of `limit`, when a minute is split into `shards`:
 * the shares add up to `limit` exactly.
 */
export const shardCap = (limit: number, shards: number, shard: number) =>
  Math.floor(limit / shards) + (shard < limit % shards ? 1 : 0);

/**
 * Charge one creation to this minute's fleet counter for `kind`, in the
 * transaction creating the row: its rollback returns the slot.
 *
 * The minute is split into min(16, limit) shards whose caps add up to the
 * limit, so no more than `limit` creations are ever charged in one minute, and
 * one is refused only once every shard is full, which is when `limit` have
 * been charged: the same limit as one counter row. One row per minute used to
 * take a row lock that every new identity and membership in the fleet waited
 * on until its transaction committed (4 to 10 ms each in measurement); now
 * each connection charges the shard its backend's process id picks, and moves
 * to another shard with room only when that one is full. The minute is the
 * transaction's: every statement of one charge counts the same minute.
 */
export async function chargeCreation(
  tx: Query,
  kind: "identity" | "membership",
  limit: number = kind === "identity"
    ? admissionLimits.newIdentitiesPerMinute
    : admissionLimits.newMembershipsPerMinute,
) {
  const shards = Math.min(CREATION_WINDOW_SHARDS, limit);
  // The shard this connection charges first, then any other with room.
  const [first] = await tx.$queryRaw<{ count: number }[]>`
    WITH mine AS (SELECT (pg_backend_pid() % ${shards}::integer)::smallint AS shard)
    INSERT INTO "CreationWindow"(kind, minute, shard, count)
    SELECT ${kind}, date_trunc('minute', now()), shard, 1 FROM mine
    ON CONFLICT (kind, minute, shard) DO UPDATE SET count = "CreationWindow".count + 1
      WHERE "CreationWindow".count < ${limit}::integer / ${shards}::integer
        + CASE WHEN "CreationWindow".shard < ${limit}::integer % ${shards}::integer THEN 1 ELSE 0 END
    RETURNING count`;
  if (first) return;
  // Full: try the shards that still have room, until one takes the charge or
  // none is left. A shard found open may fill before the upsert takes its
  // lock (the upsert re-checks), so each round re-reads which are open; a
  // full shard stays full for the rest of the minute, so this ends within
  // `shards` rounds.
  for (let round = 0; round < shards; round++) {
    const open = await tx.$queryRaw<{ shard: number }[]>`
      SELECT s::integer AS shard FROM generate_series(0, ${shards}::integer - 1) AS s
      LEFT JOIN "CreationWindow" w
        ON w.kind = ${kind} AND w.minute = date_trunc('minute', now()) AND w.shard = s
      WHERE coalesce(w.count, 0) < ${limit}::integer / ${shards}::integer
        + CASE WHEN s < ${limit}::integer % ${shards}::integer THEN 1 ELSE 0 END
      ORDER BY random() LIMIT 1`;
    if (!open.length) break;
    const shard = open[0]!.shard;
    const cap = shardCap(limit, shards, shard);
    const charged = await tx.$queryRaw<{ count: number }[]>`
      INSERT INTO "CreationWindow"(kind, minute, shard, count)
      VALUES (${kind}, date_trunc('minute', now()), ${shard}::smallint, 1)
      ON CONFLICT (kind, minute, shard) DO UPDATE SET count = "CreationWindow".count + 1
        WHERE "CreationWindow".count < ${cap}::integer
      RETURNING count`;
    if (charged.length) return;
  }
  throw new OverloadRefusal(
    kind === "identity"
      ? "Identity admission capacity reached"
      : "Room membership capacity reached",
  );
}

export async function expireCreationWindows(db: Query) {
  await db.$queryRaw`WITH expired AS (
    DELETE FROM "CreationWindow" WHERE minute < date_trunc('minute',statement_timestamp()) - interval '1 minute' RETURNING 1
  ) SELECT count(*) FROM expired`;
}
