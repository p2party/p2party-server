/**
 * The fleet's periodic deletes over shared tables run under a
 * transaction-level advisory lock per task (src/db/maintenance.ts): while
 * one worker's tick holds it, another's skips.
 */
import { afterEach, expect, test } from "bun:test";

import pg from "pg";

import { MAINTENANCE_LOCK, MAINTENANCE_TASKS } from "../../src/db/maintenance";
import { runRoutingMaintenance } from "../../src/pubsub";
import { runRoomRetention } from "../../src/utils/roomRetention";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";

let database: ThrowawayDatabase | undefined;
let holder: pg.Client | undefined;
afterEach(async () => {
  await holder?.query("ROLLBACK").catch(() => undefined);
  await holder?.end().catch(() => undefined);
  holder = undefined;
  await database?.drop();
  database = undefined;
});

/** Another worker's tick of `task`, holding its lock until rolled back. */
const holdLock = async (url: string, task: number) => {
  holder = new pg.Client({ connectionString: url });
  await holder.connect();
  await holder.query("BEGIN");
  await holder.query("SELECT pg_advisory_xact_lock($1::integer, $2::integer)", [
    MAINTENANCE_LOCK,
    task,
  ]);
};

const release = async () => {
  await holder!.query("ROLLBACK");
  await holder!.end();
  holder = undefined;
};

describeWithThrowawayPostgres("periodic deletes under an advisory lock", () => {
  test("routing maintenance skips while another tick holds its lock, and runs once it is free", async () => {
    database = await freshDatabase();
    const server = crypto.randomUUID();
    await database.client.query(
      `INSERT INTO "PendingSignal" (id, "createdAt", "targetServerId", "targetPeerId", payload)
       VALUES (gen_random_uuid(), (now() AT TIME ZONE 'UTC') - interval '1 hour', $1, gen_random_uuid(), 'old')`,
      [server],
    );
    await database.client.query(
      `INSERT INTO "CreationWindow" (kind, minute, shard, count)
       VALUES ('identity', date_trunc('minute', now()) - interval '1 hour', 0, 1)`,
    );
    const left = async () => [
      Number(
        (
          await database!.client.query(
            'SELECT count(*) AS n FROM "PendingSignal"',
          )
        ).rows[0].n,
      ),
      Number(
        (
          await database!.client.query(
            'SELECT count(*) AS n FROM "CreationWindow"',
          )
        ).rows[0].n,
      ),
    ];

    await holdLock(database.url, MAINTENANCE_TASKS.routing);
    expect(await runRoutingMaintenance(database.prisma)).toBe(false);
    expect(await left()).toEqual([1, 1]);
    // Another task's lock is another key: retention is not held up.
    expect(await runRoomRetention(database.prisma)).toBe(true);

    await release();
    expect(await runRoutingMaintenance(database.prisma)).toBe(true);
    expect(await left()).toEqual([0, 0]);
  }, 30_000);

  test("room retention skips while another tick holds its lock", async () => {
    database = await freshDatabase();
    const old = new Date(Date.now() - 400 * 24 * 3600 * 1000);
    await database.prisma.peer.create({
      data: {
        id: "00000000-0000-4000-8000-0000000000e1",
        publicKey: "e1".repeat(32),
        lastPing: BigInt(old.getTime()),
        createdAt: old,
        updatedAt: old,
      },
    });
    await holdLock(database.url, MAINTENANCE_TASKS.retention);
    expect(await runRoomRetention(database.prisma)).toBe(false);
    expect(await database.prisma.peer.count()).toBe(1);
    await release();
    expect(await runRoomRetention(database.prisma)).toBe(true);
    expect(await database.prisma.peer.count()).toBe(0);
  }, 30_000);
});
