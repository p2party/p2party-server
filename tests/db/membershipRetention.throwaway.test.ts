/**
 * An idle membership does not hold an identity slot for ever
 * (roomRetention.ts expireIdleMemberships): the memberships of an identity
 * offline for longer than MEMBERSHIP_RETENTION_MS are removed, each
 * departure is announced to the room's online members as an ordinary leave,
 * and the identity can then be replaced at the ceiling.
 */
import { afterEach, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";

import { PrismaClient } from "../../src/generated/prisma/client/client";
import {
  createPersistVerifiedIdentity,
  provisionalPeerId,
  replaceInactiveIdentities,
} from "../../src/utils/peerIdentity";
import {
  expireIdleMemberships,
  MEMBERSHIP_RETENTION_MS,
} from "../../src/utils/roomRetention";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  type ThrowawayDatabase,
} from "./throwawayPostgres";

import type { P2PartyWSClient } from "../../src/wsServer";

let database: ThrowawayDatabase | undefined;
afterEach(async () => {
  await database?.drop();
  database = undefined;
});

/** The worker the online members are on, with a live lease. */
const LIVE = "33333333-3333-4333-8333-333333333333";

const member = async (
  db: ThrowawayDatabase,
  room: string,
  offlineMs: number | undefined,
  generation = randomUUID(),
) => {
  const id = randomUUID();
  await db.client.query(
    `INSERT INTO "Peer" (id, "publicKey", "lastPing", "createdAt", "updatedAt", "serverId", "socketGeneration", "lastSocketGeneration")
     VALUES ($1, $2, 0, (now() AT TIME ZONE 'UTC') - $3::double precision * interval '1 millisecond', (now() AT TIME ZONE 'UTC') - $3::double precision * interval '1 millisecond', $4, $5, $6)`,
    [
      id,
      randomBytes(32).toString("hex"),
      offlineMs ?? 0,
      offlineMs === undefined ? LIVE : null,
      offlineMs === undefined ? generation : null,
      generation,
    ],
  );
  await db.client.query(`INSERT INTO "_PeerRooms" ("A", "B") VALUES ($1, $2)`, [
    id,
    room,
  ]);
  return { id, generation };
};

const departures = async (
  db: ThrowawayDatabase,
): Promise<Record<string, unknown>[]> =>
  (
    await db.client.query<{ target: string; payload: string }>(
      `SELECT "targetPeerId" AS target, payload FROM "PendingSignal" WHERE "targetServerId" = $1 ORDER BY sequence`,
      [LIVE],
    )
  ).rows.map(({ target, payload }) => ({
    target,
    ...(JSON.parse(payload) as Record<string, unknown>),
  }));

const memberships = async (db: ThrowawayDatabase, id: string) =>
  Number(
    (
      await db.client.query(
        `SELECT count(*) AS n FROM "_PeerRooms" WHERE "A" = $1`,
        [id],
      )
    ).rows[0].n,
  );

const setUp = async () => {
  database = await freshDatabase();
  const db = database;
  await db.client.query(
    'INSERT INTO "Worker" ("serverId", "lastSeenAt") VALUES ($1, now())',
    [LIVE],
  );
  const room = (
    await db.prisma.room.create({
      data: { identifier: randomBytes(64).toString("hex") },
    })
  ).id;
  return { db, room };
};

describeWithThrowawayPostgres("membership retention", () => {
  test("a member offline past retention loses its membership, the room is told once as a leave, and it becomes replaceable", async () => {
    const { db, room } = await setUp();
    const online = await member(db, room, undefined);
    const idle = await member(db, room, MEMBERSHIP_RETENTION_MS + 60_000);

    expect(await expireIdleMemberships(db.prisma)).toBe(1);
    expect(await memberships(db, idle.id)).toBe(0);
    expect(await memberships(db, online.id)).toBe(1);
    expect(await departures(db)).toEqual([
      {
        target: online.id,
        type: "peerLeft",
        roomId: room,
        peerId: idle.id,
        reason: "left",
        socketGeneration: idle.generation,
        protocolVersion: 7,
      },
    ]);
    // A second run finds nothing more to do.
    expect(await expireIdleMemberships(db.prisma)).toBe(0);
    expect(await departures(db)).toHaveLength(1);

    // At the ceiling (two rows), a newcomer replaces the idle identity, now
    // in no room; its departure frame is addressed to the online member, not
    // to it.
    const key = randomBytes(32).toString("hex");
    const persist = createPersistVerifiedIdentity(
      db.prisma,
      () => true,
      2,
      Date.now,
      undefined,
      undefined,
      undefined,
      undefined,
      replaceInactiveIdentities,
    );
    const socket = {
      data: {
        peerId: provisionalPeerId(key),
        publicKey: key,
        isVerified: true,
        isAuthenticating: false,
        socketGeneration: randomUUID(),
        challengeNonce: "",
        challengeId: "",
        isAlive: true,
      },
      readyState: 1,
      getBufferedAmount: () => 0,
      send: () => 1,
      close: () => {},
    } as unknown as P2PartyWSClient;
    expect(await persist(socket)).toMatchObject({ created: true });
    expect(
      await db.prisma.peer.findUnique({ where: { id: idle.id } }),
    ).toBeNull();
    expect(
      await db.prisma.peer.findUnique({ where: { id: online.id } }),
    ).not.toBeNull();
  }, 30_000);

  test("a member offline within retention keeps its membership", async () => {
    const { db, room } = await setUp();
    await member(db, room, undefined);
    const recent = await member(db, room, MEMBERSHIP_RETENTION_MS - 60_000);
    const overnight = await member(db, room, 24 * 60 * 60_000);
    const pinged = await member(db, room, MEMBERSHIP_RETENTION_MS + 60_000);
    await db.client.query('UPDATE "Peer" SET "lastPing" = $1 WHERE id = $2', [
      Date.now(),
      pinged.id,
    ]);
    expect(await expireIdleMemberships(db.prisma)).toBe(0);
    expect(await memberships(db, pinged.id)).toBe(1);
    expect(await memberships(db, recent.id)).toBe(1);
    expect(await memberships(db, overnight.id)).toBe(1);
    expect(await departures(db)).toEqual([]);
  }, 30_000);

  test("two workers sweeping at once remove each membership exactly once and announce each departure exactly once", async () => {
    const { db, room } = await setUp();
    const onlines = [];
    for (let i = 0; i < 3; i++) onlines.push(await member(db, room, undefined));
    const idle = [];
    for (let i = 0; i < 40; i++)
      idle.push(await member(db, room, MEMBERSHIP_RETENTION_MS + 60_000 + i));
    // A second worker's own pool.
    const other = new PrismaClient({
      adapter: new PrismaPg({ connectionString: db.url }),
    });
    try {
      const counts = await Promise.all([
        expireIdleMemberships(db.prisma),
        expireIdleMemberships(other),
        expireIdleMemberships(db.prisma),
        expireIdleMemberships(other),
      ]);
      let removed = counts.reduce((sum, n) => sum + n, 0);
      // Whatever a run's batch left, the next run takes.
      for (let n; (n = await expireIdleMemberships(db.prisma)) > 0;)
        removed += n;
      expect(removed).toBe(40);
    } finally {
      await other.$disconnect();
    }
    for (const { id } of idle) expect(await memberships(db, id)).toBe(0);
    const frames = await departures(db);
    expect(frames).toHaveLength(40 * onlines.length);
    const keys = new Set(frames.map((f) => `${f.target}:${String(f.peerId)}`));
    expect(keys.size).toBe(frames.length);
  }, 60_000);
});
