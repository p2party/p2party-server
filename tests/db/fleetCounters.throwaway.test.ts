/**
 * The two fleet counters without a hot row (migration
 * 20261205000000_signaling_scale): the identity count kept by triggers and
 * read for creation (src/db/identityCount.ts), and the per-minute creation
 * window split into shards (src/db/creationWindow.ts). Both must hold their
 * limits exactly under concurrency, as the single counter row and the
 * serializable count() did.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, test } from "bun:test";

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../src/generated/prisma/client/client";
import { chargeCreation } from "../../src/db/creationWindow";
import {
  countIdentitiesForCreation,
  IdentityCountNearCeiling,
} from "../../src/db/identityCount";
import { OverloadRefusal } from "../../src/utils/socketAuth";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";

let database: ThrowawayDatabase | undefined;
const clients: PrismaClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect();
  await database?.drop();
  database = undefined;
});

/** A client with its own pool of `connections`, as a worker has. */
const worker = (connections: number) => {
  const client = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: database!.url,
      max: connections,
    }),
  });
  clients.push(client);
  return client;
};

const sum = async (sql: string): Promise<number> =>
  Number((await database!.client.query(sql)).rows[0].n);

const insertPeer = (db: { $executeRaw: PrismaClient["$executeRaw"] }) =>
  db.$executeRaw`INSERT INTO "Peer" (id, "publicKey", "lastPing", "updatedAt")
    VALUES (${randomUUID()}::uuid, ${randomBytes(32).toString("hex")}, 0, now())`;

/** One identity creation: count, then insert below the ceiling. */
const create = async (db: PrismaClient, max: number): Promise<boolean> => {
  for (;;)
    try {
      return await db.$transaction(
        async (tx) => {
          const identities = await countIdentitiesForCreation(tx, max);
          if (identities >= max) return false;
          await insertPeer(tx);
          return true;
        },
        { isolationLevel: "ReadCommitted", maxWait: 30_000, timeout: 30_000 },
      );
    } catch (error) {
      if (!(error instanceof IdentityCountNearCeiling)) throw error;
    }
};

describeWithThrowawayPostgres("fleet counters without a hot row", () => {
  test("the identity count follows every insert, delete and truncate, from any connection", async () => {
    database = await freshDatabase();
    const count = () => sum('SELECT sum(count) AS n FROM "IdentityCount"');
    const rows = () => sum('SELECT count(*) AS n FROM "Peer"');
    const workers = [worker(4), worker(4)];
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => insertPeer(workers[i % 2]!)),
    );
    await database.client.query(
      `INSERT INTO "Peer" (id, "publicKey", "lastPing", "updatedAt")
       SELECT gen_random_uuid(), md5(random()::text) || md5(random()::text), 0, now() FROM generate_series(1, 25)`,
    );
    expect(await count()).toBe(65);
    expect(await rows()).toBe(65);
    await database.client.query(
      'DELETE FROM "Peer" WHERE id IN (SELECT id FROM "Peer" LIMIT 7)',
    );
    // A statement that inserts nothing changes nothing.
    await database.client.query(
      `INSERT INTO "Peer" (id, "publicKey", "lastPing", "updatedAt")
       SELECT id, "publicKey", 0, now() FROM "Peer" LIMIT 1 ON CONFLICT DO NOTHING`,
    );
    expect(await count()).toBe(58);
    expect(await rows()).toBe(58);
    await database.client.query('TRUNCATE "Peer" CASCADE');
    expect(await count()).toBe(0);
  }, 60_000);

  test("concurrent creations from two workers stop exactly at the ceiling", async () => {
    database = await freshDatabase();
    const max = 25;
    const workers = [worker(5), worker(5)];
    const created = await Promise.all(
      Array.from({ length: 80 }, (_, i) => create(workers[i % 2]!, max)),
    );
    expect(created.filter(Boolean)).toHaveLength(max);
    expect(await sum('SELECT count(*) AS n FROM "Peer"')).toBe(max);
  }, 60_000);

  test("far below the ceiling creations share the lock; near it they take turns, and still stop exactly", async () => {
    database = await freshDatabase();
    const slack = await sum(
      "SELECT current_setting('max_connections')::int AS n",
    );
    const max = slack + 60;
    const workers = [worker(5), worker(5)];
    // Shared mode: none of these comes within max_connections of the ceiling.
    const early = await Promise.all(
      Array.from({ length: 40 }, (_, i) => create(workers[i % 2]!, max)),
    );
    expect(early.every(Boolean)).toBe(true);
    // Fill to just under the ceiling's reach, then race past it.
    await database.client.query(
      `INSERT INTO "Peer" (id, "publicKey", "lastPing", "updatedAt")
       SELECT gen_random_uuid(), md5(random()::text) || md5(random()::text), 0, now()
       FROM generate_series(1, $1::integer)`,
      [slack - 10],
    );
    const late = await Promise.all(
      Array.from({ length: 80 }, (_, i) => create(workers[i % 2]!, max)),
    );
    expect(late.filter(Boolean)).toHaveLength(30);
    expect(await sum('SELECT count(*) AS n FROM "Peer"')).toBe(max);
  }, 60_000);

  for (const limit of [5, 37]) {
    test(`a minute's creation window of ${String(limit)} charges exactly ${String(limit)} across shards and workers`, async () => {
      database = await freshDatabase();
      const workers = [worker(8), worker(8)];
      const charge = async (db: PrismaClient): Promise<boolean> => {
        try {
          await db.$transaction(
            async (tx) => {
              await chargeCreation(tx, "membership", limit);
            },
            { maxWait: 30_000, timeout: 30_000 },
          );
          return true;
        } catch (error) {
          if (error instanceof OverloadRefusal) return false;
          throw error;
        }
      };
      const {
        rows: [time],
      } = await database.client.query(
        "SELECT extract(second from clock_timestamp())::float8 AS second",
      );
      if (time.second > 50) await Bun.sleep((60.5 - time.second) * 1000);
      const charged = await Promise.all(
        Array.from({ length: 120 }, (_, i) => charge(workers[i % 2]!)),
      );
      expect(charged.filter(Boolean)).toHaveLength(limit);
      expect(
        await sum(
          `SELECT sum(count) AS n FROM "CreationWindow" WHERE kind = 'membership'`,
        ),
      ).toBe(limit);
      expect(
        await sum(
          `SELECT count(*) AS n FROM "CreationWindow" WHERE kind = 'membership'`,
        ),
      ).toBe(Math.min(16, limit));
    }, 90_000);
  }

  test("a rolled-back creation returns its slot", async () => {
    database = await freshDatabase();
    const db = worker(2);
    await expect(
      db.$transaction(async (tx) => {
        await chargeCreation(tx, "identity", 1);
        throw new Error("the creation failed");
      }),
    ).rejects.toThrow("the creation failed");
    await db.$transaction(async (tx) => {
      await chargeCreation(tx, "identity", 1);
    });
    await expect(
      db.$transaction(async (tx) => {
        await chargeCreation(tx, "identity", 1);
      }),
    ).rejects.toBeInstanceOf(OverloadRefusal);
  }, 60_000);
});
