/**
 * Who a newcomer at the identity ceiling may replace
 * (peerIdentity.ts replaceInactiveIdentities): only an identity that is
 * offline, has been for at least the reconnect grace by the database's
 * clock, holds no room membership and has no frame queued for it.
 */
import { afterEach, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";

import {
  createPersistVerifiedIdentity,
  IdentityAdmissionRefused,
  provisionalPeerId,
  replaceInactiveIdentities,
} from "../../src/utils/peerIdentity";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
  holdRetentionForAdmissionTest,
  type ThrowawayDatabase,
} from "./throwawayPostgres";
import {
  login,
  startSignalingWorker,
  type SignalingWorker,
} from "./signalingWorker";

import type { P2PartyWSClient } from "../../src/wsServer";

let database: ThrowawayDatabase | undefined;
const workers: SignalingWorker[] = [];
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.stop();
  await database?.drop();
  database = undefined;
});

const provedSocket = (publicKey: string) =>
  ({
    data: {
      peerId: provisionalPeerId(publicKey),
      publicKey,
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
  }) as unknown as P2PartyWSClient;

/**
 * An offline identity whose claim was released `offlineFor` ago by the
 * database's clock ("updatedAt" holds UTC, as Prisma writes it), with the
 * last login `lastPing`, created before its most recent disconnect.
 */
const offlineIdentity = async (
  db: ThrowawayDatabase,
  lastPing: number,
  offlineFor: string,
  room?: string,
) => {
  const id = randomUUID();
  await db.client.query(
    `INSERT INTO "Peer" (id, "publicKey", "lastPing", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC') - interval '200 days', (now() AT TIME ZONE 'UTC') - $4::interval)`,
    [id, randomBytes(32).toString("hex"), lastPing, offlineFor],
  );
  if (room)
    await db.client.query(
      `INSERT INTO "_PeerRooms" ("A", "B") VALUES ($1, $2)`,
      [id, room],
    );
  return id;
};

const persistAt = (db: ThrowawayDatabase, ceiling: number) =>
  createPersistVerifiedIdentity(
    db.prisma,
    () => true,
    ceiling,
    Date.now,
    undefined,
    undefined,
    undefined,
    undefined,
    replaceInactiveIdentities,
  );

const exists = async (db: ThrowawayDatabase, id: string) =>
  Number(
    (
      await db.client.query('SELECT count(*) AS n FROM "Peer" WHERE id = $1', [
        id,
      ])
    ).rows[0].n,
  ) === 1;

describeWithThrowawayPostgres("who a newcomer at the ceiling replaces", () => {
  test("not an identity offline for less than the grace, nor one with a frame queued for it: the newcomer is refused", async () => {
    database = await freshDatabase();
    const db = database;
    const room = (
      await db.prisma.room.create({
        data: { identifier: randomBytes(64).toString("hex") },
      })
    ).id;
    // The two oldest logins of the table, so a rule without these
    // conditions takes them first.
    const brieflyOffline = await offlineIdentity(db, 1, "24 hours");
    const awaitingFrames = await offlineIdentity(db, 2, "91 days");
    await db.prisma.pendingSignal.create({
      data: {
        targetServerId: randomUUID(),
        targetPeerId: awaitingFrames,
        payload: "queued",
      },
    });
    const members: string[] = [];
    for (let i = 0; i < 4; i++)
      members.push(await offlineIdentity(db, 10 + i, "1 hour", room));
    const persist = persistAt(db, 6);

    for (let i = 0; i < 2; i++) {
      const refused = await persist(
        provedSocket(randomBytes(32).toString("hex")),
      ).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(IdentityAdmissionRefused);
    }
    expect(await exists(db, brieflyOffline)).toBe(true);
    expect(await exists(db, awaitingFrames)).toBe(true);
    for (const member of members) expect(await exists(db, member)).toBe(true);
    expect(await db.prisma.pendingSignal.count()).toBe(1);
    expect(await db.prisma.peer.count()).toBe(6);
  }, 30_000);

  test("an identity offline past the grace, in no room and with nothing queued, is replaced", async () => {
    database = await freshDatabase();
    const db = database;
    const room = (
      await db.prisma.room.create({
        data: { identifier: randomBytes(64).toString("hex") },
      })
    ).id;
    const replaceable = await offlineIdentity(db, 1, "91 days");
    await offlineIdentity(db, 2, "1 hour", room);
    await offlineIdentity(db, 3, "1 hour", room);
    const key = randomBytes(32).toString("hex");
    expect(await persistAt(db, 3)(provedSocket(key))).toMatchObject({
      created: true,
    });
    expect(await exists(db, replaceable)).toBe(false);
    expect(await exists(db, provisionalPeerId(key))).toBe(true);
    expect(await db.prisma.peer.count()).toBe(3);
  }, 30_000);

  test("a queued row past its own expiry protects nothing", async () => {
    database = await freshDatabase();
    const db = database;
    const room = (
      await db.prisma.room.create({
        data: { identifier: randomBytes(64).toString("hex") },
      })
    ).id;
    // Older than PENDING_SIGNAL_MAX_AGE_MS (120 s): only the age sweep's.
    const stale = await offlineIdentity(db, 1, "91 days");
    await db.client.query(
      `INSERT INTO "PendingSignal" (id, "createdAt", "targetServerId", "targetPeerId", payload)
       VALUES (gen_random_uuid(), (now() AT TIME ZONE 'UTC') - interval '5 minutes', $1, $2, 'old')`,
      [randomUUID(), stale],
    );
    await offlineIdentity(db, 2, "1 hour", room);
    expect(
      await persistAt(db, 2)(provedSocket(randomBytes(32).toString("hex"))),
    ).toMatchObject({ created: true });
    expect(await exists(db, stale)).toBe(false);
  }, 30_000);

  test("two workers racing at the ceiling never replace more identities than they admit", async () => {
    database = await freshDatabase();
    const db = database;
    await holdRetentionForAdmissionTest(db);
    const ceiling = 20;
    for (let i = 0; i < 2; i++)
      workers.push(
        await startSignalingWorker(db.url, {
          MAX_PERSISTENT_IDENTITIES: String(ceiling),
        }),
      );
    const room = (
      await db.prisma.room.create({
        data: { identifier: randomBytes(64).toString("hex") },
      })
    ).id;
    const replaceable: string[] = [];
    for (let i = 0; i < 8; i++)
      replaceable.push(await offlineIdentity(db, i, "91 days"));
    for (let i = 0; i < ceiling - 8; i++)
      await offlineIdentity(db, 100 + i, "1 hour", room);

    const results = await Promise.allSettled(
      Array.from({ length: 16 }, (_, i) =>
        login(workers[i % 2]!, { ip: `10.${String(i + 1)}.0.1` }),
      ),
    );
    const admitted = results.filter((r) => r.status === "fulfilled").length;
    for (const result of results)
      if (result.status === "fulfilled") result.value.close();
      else expect(String(result.reason)).toContain("closed 1013");
    let replaced = 0;
    for (const id of replaceable) if (!(await exists(db, id))) replaced++;
    expect(admitted).toBe(replaced);
    expect(admitted).toBe(8);
    expect(await db.prisma.peer.count()).toBe(ceiling);
    expect(
      await db.prisma.peer.count({ where: { rooms: { some: { id: room } } } }),
    ).toBe(ceiling - 8);
  }, 60_000);
});
